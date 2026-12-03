// What the Bun and the Node entries share: options, the root app around the app's routes, the
// drain of running handlers, and the stop.
import { type Context, type Env, Hono, type Next, type Schema } from "hono";
import { Failure } from "../failure/failure.ts";
import type { App } from "../lifecycle/lifecycle.ts";
import { currentLogger, type Logger } from "../logging/logging.ts";
import { type Closer, listenSocket } from "../socket/socket.ts";
import { httpUnit } from "../work/http.ts";
import { jsonAsUsage, notFound, onError } from "./errors.ts";

/** How long stop waits for running handlers before it closes every connection. */
export const SHUTDOWN_GRACE_MS = 10_000;
/** The listen address when neither address nor socket is given. */
export const DEFAULT_ADDRESS = "127.0.0.1:8080";
/** How long a kept-alive connection may stay idle. */
export const IDLE_TIMEOUT_MS = 120_000;
/** How long a client may take to send the request's headers (Node entry; Bun has no such bound). */
export const HEADERS_TIMEOUT_MS = 10_000;

const PREFLIGHT_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";

/** serve's options; every field is optional. */
export type ServeOptions = {
	/** The run's handle: the server's stop registers as its stop step "http", and app.log is the default logger. */
	app?: Pick<App, "onStop" | "log">;
	/** The logger of request.handled; default app.log, else currentLogger(). */
	logger?: Logger;
	/** host:port to listen on (port 0 picks a free one); default 127.0.0.1:8080. Not with socket. */
	address?: string;
	/** The Unix socket to listen on, through listenSocket (socketPath gives the house path). Not with address. */
	socket?: string;
	/** Origins whose browsers may call the API; "*" allows every origin. */
	cors?: readonly string[];
	/** How long stop waits for running handlers; default SHUTDOWN_GRACE_MS. */
	graceMs?: number;
	/** Bun entry only: Bun.serve routes served ahead of the app, such as an imported index.html. */
	routes?: Record<string, unknown>;
	/** Bun entry only: Bun.serve's development mode for routes (hot reload); default false. */
	development?: boolean;
};

/** A listening server: where it listens, its stop, and a promise that settles once it stopped. */
export type HttpServer = {
	/** http://<host>:<port> for an address, http://localhost for a socket. */
	readonly url: string;
	/** The bound port; undefined on a socket. */
	readonly port: number | undefined;
	/** The socket path; undefined on an address. */
	readonly socket: string | undefined;
	/**
	 * Stops accepting and waits for running handlers, then ends every open text/event-stream body
	 * and waits for the responses still being written; at the grace it closes every connection
	 * left. A socket file is removed. Later calls return the same promise.
	 */
	stop(): Promise<void>;
	/** Settles when stop has finished. */
	readonly closed: Promise<void>;
};

/** The root app's fetch, as an entry hands each request to it. */
export type Fetch = (request: Request) => Response | Promise<Response>;

/** Where an entry listens: a TCP host and port, or a Unix socket path. */
export type Target = { hostname: string; port: number } | { socket: string };

/** What an entry gives the shared code once it listens. */
export type Listening = {
	readonly port: number | undefined;
	/**
	 * Without force: stops taking connections and closes idle ones. With force: closes every
	 * connection left. Either way it settles once the server has closed.
	 */
	stop(force: boolean): Promise<void>;
};

/** An entry's listen; it throws the runtime's error (code EADDRINUSE and so on) when it cannot. */
export type Listen = (fetch: Fetch, target: Target) => Promise<Listening>;

/** serve over an entry's listen: the root app, the listen on the target, the stop step. */
export async function serveWith<E extends Env, S extends Schema, P extends string>(listen: Listen, api: Hono<E, S, P>, options: ServeOptions): Promise<HttpServer> {
	const log = options.logger ?? options.app?.log ?? currentLogger();
	if (log === undefined) throw new TypeError("serve needs a logger: pass options.logger or options.app, or call it inside run or withLogger");
	if (options.address !== undefined && options.socket !== undefined) throw new TypeError("serve takes address or socket, not both");
	const drain = new Drain();
	const streams = new Streams();
	let listening: Listening | undefined;
	const root = buildRoot(api, { logger: log, cors: options.cors ?? [], drain, streams });
	const graceMs = options.graceMs ?? SHUTDOWN_GRACE_MS;
	const shutdown = async (): Promise<void> => {
		if (listening === undefined) return;
		const deadline = performance.now() + graceMs;
		const closing = listening.stop(false);
		await drain.idle(graceMs);
		streams.end();
		await within(closing, deadline - performance.now());
		await Promise.all([listening.stop(true), closing]);
	};
	const bind = async (target: Target): Promise<Listening> => {
		listening = await listen(root.fetch, target);
		return listening;
	};
	let stop: Closer;
	let url: string;
	if (options.socket !== undefined) {
		const path = options.socket;
		stop = await listenSocket(path, async (p) => {
			await bind({ socket: p });
			return shutdown;
		});
		url = "http://localhost";
	} else {
		const address = options.address ?? DEFAULT_ADDRESS;
		const { hostname, port } = parseAddress(address);
		try {
			await bind({ hostname, port });
		} catch (error) {
			throw bindFailure(error, address);
		}
		stop = shutdown;
		url = `http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${listening?.port}`;
	}
	let stopped: Promise<void> | undefined;
	let settle: () => void = () => {};
	const closed = new Promise<void>((resolve) => {
		settle = resolve;
	});
	const server: HttpServer = {
		url,
		port: listening?.port,
		socket: options.socket,
		stop: () => {
			stopped ??= Promise.resolve(stop()).finally(settle);
			return stopped;
		},
		closed,
	};
	options.app?.onStop("http", () => server.stop());
	return server;
}

type RootOptions = { logger: Logger; cors: readonly string[]; drain: Drain; streams: Streams };

/**
 * The root app: GET /healthz answered with "ok" and no line, then httpUnit with CORS and the JSON
 * check inside it, then the app's routes; notFound and onError answer with the envelope.
 */
export function buildRoot<E extends Env, S extends Schema, P extends string>(api: Hono<E, S, P>, options: RootOptions): Hono {
	const root = new Hono();
	const { drain, streams } = options;
	root.use(async (c, next) => {
		drain.enter();
		try {
			await next();
		} finally {
			drain.leave();
		}
		const body = c.res.body;
		if (body !== null && (c.res.headers.get("Content-Type") ?? "").startsWith("text/event-stream")) c.res = new Response(streams.track(body), c.res);
	});
	root.get("/healthz", (c) => c.text("ok\n"));
	const unit = httpUnit({ logger: options.logger });
	const cors = corsFor(options.cors);
	// One middleware, so httpUnit's route check sees the app's handler right after its own.
	root.use((c, next) =>
		unit(c, async () => {
			jsonAsUsage(c);
			await cors(c, next);
		}),
	);
	root.route("/", api);
	root.notFound(notFound(root));
	root.onError(onError);
	return root;
}

function corsFor(origins: readonly string[]): (c: Context, next: Next) => Promise<void> {
	const allowed = (origin: string) => origins.includes("*") || origins.includes(origin);
	return async (c, next) => {
		const origin = c.req.header("Origin") ?? "";
		if (origin === "" || !allowed(origin)) {
			await next();
			return;
		}
		if (c.req.method === "OPTIONS" && (c.req.header("Access-Control-Request-Method") ?? "") !== "") {
			const headers = new Headers({
				"Access-Control-Allow-Origin": origin,
				Vary: "Origin",
				"Access-Control-Allow-Methods": PREFLIGHT_METHODS,
				"Access-Control-Max-Age": "600",
			});
			const asked = c.req.header("Access-Control-Request-Headers") ?? "";
			if (asked !== "") headers.set("Access-Control-Allow-Headers", asked);
			c.res = new Response(null, { status: 204, headers });
			return;
		}
		await next();
		c.header("Access-Control-Allow-Origin", origin);
		c.header("Vary", "Origin", { append: true });
	};
}

/** Counts running handlers; idle settles when none runs or the bound has passed. */
export class Drain {
	#running = 0;
	#waiters: (() => void)[] = [];

	enter(): void {
		this.#running++;
	}

	leave(): void {
		this.#running--;
		if (this.#running === 0) for (const wake of this.#waiters.splice(0)) wake();
	}

	idle(boundMs: number): Promise<void> {
		if (this.#running === 0) return Promise.resolve();
		return new Promise((resolve) => {
			const timer = setTimeout(resolve, boundMs);
			this.#waiters.push(() => {
				clearTimeout(timer);
				resolve();
			});
		});
	}
}

/** Open event-stream bodies, which end at stop: the source is cancelled (a Hono stream sees aborted) and the response ends cleanly. */
export class Streams {
	#open = new Set<() => void>();
	#ended = false;

	track(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
		const reader = body.getReader();
		const open = this.#open;
		let end: () => void = () => {};
		const out = new ReadableStream<Uint8Array>({
			start(controller) {
				end = () => {
					open.delete(end);
					reader.cancel().catch(() => {});
					try {
						controller.close();
					} catch {
						// already closed
					}
				};
				open.add(end);
			},
			async pull(controller) {
				let chunk: Awaited<ReturnType<typeof reader.read>>;
				try {
					chunk = await reader.read();
				} catch (error) {
					open.delete(end);
					throw error;
				}
				const { done, value } = chunk;
				if (!open.has(end)) return;
				if (done) {
					open.delete(end);
					controller.close();
				} else {
					controller.enqueue(value);
				}
			},
			cancel(reason) {
				open.delete(end);
				return reader.cancel(reason);
			},
		});
		if (this.#ended) end();
		return out;
	}

	/** Ends every open stream, and from now on every stream tracked. */
	end(): void {
		this.#ended = true;
		for (const end of [...this.#open]) end();
	}
}

/** Settles with promise, or after ms, whichever comes first. */
async function within(promise: Promise<void>, ms: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([promise, new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.max(0, ms))))]);
	clearTimeout(timer);
}

/** Splits host:port ([v6]:port for IPv6); a usage Failure when it is not one. */
export function parseAddress(address: string): { hostname: string; port: number } {
	const match = /^(?:\[([^\]]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(address);
	const port = Number(match?.[3]);
	const hostname = match?.[1] ?? match?.[2];
	if (hostname === undefined || !(port >= 0 && port <= 65535)) {
		throw new Failure("usage", `the listen address ${JSON.stringify(address)} is not host:port`, "give it as host:port, such as 127.0.0.1:8080", {
			details: { address },
		});
	}
	return { hostname, port };
}

function bindFailure(error: unknown, address: string): Failure {
	const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
	const message = error instanceof Error ? error.message : String(error);
	if (code === "EADDRINUSE") {
		return new Failure("conflict", `the address ${address} is in use`, "stop the program that listens there, or choose another address", {
			details: { address },
			cause: error,
		});
	}
	const cls = code === "EACCES" ? "permission" : "internal";
	return new Failure(cls, `cannot listen on ${address}: ${message}`, "check the address", { details: { address }, cause: error });
}
