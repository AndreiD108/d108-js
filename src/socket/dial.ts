// The client's side: the checks before a connect, the connect, and the two HTTP clients over it.
import { lstatSync, type Stats } from "node:fs";
import { Agent, type AgentOptions } from "node:http";
import { connect, type Socket } from "node:net";
import { dirname } from "node:path";
import type { Duplex } from "node:stream";
import { Failure } from "../failure/failure.ts";
import { checkOwner, codeOf, fsFailure, ownedDir } from "./check.ts";

/**
 * Checks the socket at path before a client connects: it refuses a socket or directory another
 * user owns (permission) and a symlink or other file in place of the socket (conflict), and
 * fails as remote with "start it: <start>" as the next step when there is no socket.
 */
export function checkSocket(path: string, start: string): void {
	try {
		ownedDir(dirname(path));
	} catch (error) {
		if (error instanceof Failure && codeOf(error.cause) === "ENOENT") throw noDaemon(path, start, error.cause);
		throw error;
	}
	let st: Stats;
	try {
		st = lstatSync(path);
	} catch (error) {
		if (codeOf(error) === "ENOENT") throw noDaemon(path, start, error);
		throw fsFailure(error, path);
	}
	checkOwner(st, path);
	// The connect follows a symlink, so only a socket file itself passes the owner check.
	if (!st.isSocket()) {
		throw new Failure("conflict", `${path} is not a socket`, `move the file away, then start the daemon: ${start}`, { details: { path } });
	}
}

/**
 * Connects to the daemon's socket at path after checkSocket. A refused connect is the remote
 * failure that names start; an aborted signal rejects with its reason.
 */
export function dialSocket(path: string, start: string, options: { signal?: AbortSignal } = {}): Promise<Socket> {
	const { signal } = options;
	return new Promise((resolve, reject) => {
		signal?.throwIfAborted();
		checkSocket(path, start);
		const conn = connect(path);
		const onAbort = () => {
			conn.destroy();
			reject(signal?.reason);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		conn.once("connect", () => {
			signal?.removeEventListener("abort", onAbort);
			conn.off("error", onError);
			resolve(conn);
		});
		const onError = (error: Error) => {
			signal?.removeEventListener("abort", onAbort);
			reject(connectFailure(path, start, error));
		};
		conn.once("error", onError);
	});
}

/**
 * A node:http Agent whose every connection is dialSocket(path, start), whatever the request's
 * host: `http.request("http://app/v1/things", { agent: socketAgent(path, start) })`.
 */
export function socketAgent(path: string, start: string, options: AgentOptions = {}): Agent {
	return new SocketAgent(path, start, options);
}

class SocketAgent extends Agent {
	readonly #path: string;
	readonly #start: string;

	constructor(path: string, start: string, options: AgentOptions) {
		super(options);
		this.#path = path;
		this.#start = start;
	}

	override createConnection(_options: unknown, callback?: (error: Error | null, stream: Duplex) => void): undefined {
		dialSocket(this.#path, this.#start).then(
			(conn) => callback?.(null, conn),
			(error: Error) => callback?.(error, undefined as unknown as Duplex),
		);
		return undefined;
	}
}

/** A fetch over the socket. */
export type SocketFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * A fetch that sends every request to the daemon's socket at path, whatever the URL's host, after
 * checkSocket; a refused connect is the remote failure that names start. It needs Bun (fetch's
 * unix option); on Node it throws a TypeError, and node:http with socketAgent is the client.
 */
export function socketFetch(path: string, start: string): SocketFetch {
	if (process.versions.bun === undefined) throw new TypeError("socketFetch needs Bun's fetch; on Node send requests with node:http and socketAgent(path, start)");
	return async (input, init) => {
		checkSocket(path, start);
		try {
			// unix is Bun's fetch option; a Node consumer's RequestInit type lacks it.
			return await fetch(input, { ...init, unix: path } as RequestInit);
		} catch (error) {
			if (init?.signal?.aborted) throw error;
			throw connectFailure(path, start, error);
		}
	};
}

function connectFailure(path: string, start: string, error: unknown): Failure {
	const code = codeOf(error);
	if (code === "ECONNREFUSED" || code === "ENOENT" || code === "ConnectionRefused" || code === "FailedToOpenSocket") return noDaemon(path, start, error);
	const message = error instanceof Error ? error.message : String(error);
	return new Failure("internal", `cannot connect to ${path}: ${message}`, "check the runtime directory", { details: { path }, cause: error });
}

function noDaemon(path: string, start: string, cause: unknown): Failure {
	return new Failure("remote", `no daemon answers on ${path}`, `start it: ${start}`, { details: { path }, cause });
}
