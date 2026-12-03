// What httpserver.cases.ts uses to reach a server: a node:http client for TCP and the socket, the
// API with the live routes, and a child process under run.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { type Agent, type IncomingHttpHeaders, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { streamSSE } from "hono/streaming";
import { serve as serveBun } from "../../src/httpserver/bun.ts";
import { currentAttrs, currentLogger } from "../../src/logging/logging.ts";
import { serve as serveNode } from "../../src/httpserver/node.ts";
import { sampleApi } from "../../src/httpserver/server.cases.ts";
import { testEnv } from "../../src/paths/paths.ts";
import { NO_LOG_ENV } from "../logs.ts";

export type Serve = typeof serveNode;

/** The entries this runtime can load: Bun.serve only under Bun. */
export const ENTRIES: [string, Serve][] = process.versions.bun === undefined ? [["node", serveNode]] : [["bun", serveBun], ["node", serveNode]];

export type Reply = { status: number; headers: IncomingHttpHeaders; body: string };

export type Target = { url: string; agent?: Agent };

/** Sends one request with node:http; the socket's agent when the target has one. */
export function send(target: Target, path: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const req = request(`${target.url}${path}`, { method: init.method ?? "GET", headers: init.headers, agent: target.agent }, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (chunk: Buffer) => chunks.push(chunk));
			res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }));
			res.on("error", reject);
		});
		req.on("error", reject);
		req.end(init.body);
	});
}

/**
 * POSTs size bytes in 64 KiB chunks, as a client streaming an upload does, and stops writing
 * once the response arrives. Status 0: a write failed (EPIPE, ECONNRESET) before the response was
 * read; on a Unix socket node:http then drops the response the server had sent.
 */
export function upload(target: Target, path: string, size: number): Promise<Reply> {
	return new Promise((resolve, reject) => {
		let answered = false;
		const req = request(`${target.url}${path}`, { method: "POST", agent: target.agent }, (res) => {
			answered = true;
			const chunks: Buffer[] = [];
			res.on("data", (chunk: Buffer) => chunks.push(chunk));
			res.on("end", () => {
				resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() });
				req.destroy();
			});
			res.on("error", reject);
		});
		req.on("error", (error: NodeJS.ErrnoException) => {
			if (error.code !== "EPIPE" && error.code !== "ECONNRESET") reject(error);
			else if (!answered) resolve({ status: 0, headers: {}, body: "" });
		});
		const chunk = Buffer.alloc(64 * 1024, "x");
		let sent = 0;
		// One chunk per loop turn, written in the check phase after the poll phase has read any
		// response: on a Unix socket a write after the server closed fails with EPIPE at once, and
		// node:http then drops the response it had not read yet.
		const write = (): void => {
			if (answered) return;
			if (sent >= size) {
				req.end();
				return;
			}
			sent += chunk.length;
			const next = () => setTimeout(() => setImmediate(write), 1);
			if (req.write(chunk)) next();
			else req.once("drain", next);
		};
		write();
	});
}

/** Announces size bytes, sends one 64 KiB chunk and waits for the response without writing more. */
export function partialUpload(target: Target, path: string, size: number): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const req = request(`${target.url}${path}`, { method: "POST", agent: target.agent, headers: { "Content-Length": String(size) } }, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (chunk: Buffer) => chunks.push(chunk));
			res.on("end", () => {
				resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() });
				req.destroy();
			});
			res.on("error", reject);
		});
		req.on("error", reject);
		req.write(Buffer.alloc(64 * 1024, "x"));
	});
}

/** A short socket path in a fresh temp folder, and the folder's remover. */
export function tempSocket(): { path: string; remove: () => void } {
	const base = mkdtempSync(join(tmpdir(), "d108-hs-"));
	return { path: join(base, "run", "app.sock"), remove: () => rmSync(base, { recursive: true, force: true }) };
}

export type Live = { streamEnded: boolean; uploadChunks: number; floodWritten: number; floodEnded: boolean; release: () => void; entered: Promise<void> };

/** sampleApi plus the live routes: cookies, a bounded upload, endless streams, a gated request, the context after await. */
export function liveApi(): { api: ReturnType<typeof sampleApi>; live: Live } {
	const api = sampleApi();
	let release: () => void = () => {};
	let enter: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const live: Live = {
		streamEnded: false,
		uploadChunks: 0,
		floodWritten: 0,
		floodEnded: false,
		release: () => release(),
		entered: new Promise<void>((resolve) => {
			enter = resolve;
		}),
	};
	api.get("/v1/cookies", (c) => {
		c.header("Set-Cookie", "a=1", { append: true });
		c.header("Set-Cookie", "b=2", { append: true });
		return c.body(null, 204);
	});
	api.post("/v1/upload", async (c) => {
		const reader = c.req.raw.body?.getReader();
		let size = 0;
		while (reader !== undefined) {
			const { done, value } = await reader.read();
			if (done) break;
			live.uploadChunks++;
			size += value.byteLength;
			if (size > 1024) {
				// No cancel: the server reads and drops the rest, so the client can read the 413 before a close.
				reader.releaseLock();
				return c.json({ class: "usage", message: "the body is over 1024 bytes", next_step: "send less" }, 413);
			}
		}
		return c.json({ size });
	});
	api.get("/v1/events", (c) =>
		streamSSE(c, async (stream) => {
			let n = 0;
			while (!stream.aborted) {
				await stream.writeSSE({ data: String(n++) });
				await stream.sleep(20);
			}
			live.streamEnded = true;
		}),
	);
	api.get("/v1/flood", (c) =>
		streamSSE(c, async (stream) => {
			const data = "x".repeat(16 * 1024);
			while (!stream.aborted) {
				await stream.writeSSE({ data });
				live.floodWritten++;
			}
			live.floodEnded = true;
		}),
	);
	api.get("/v1/context", async (c) => {
		await new Promise((resolve) => setTimeout(resolve, 20));
		currentLogger()?.info("after the wait");
		return c.json(Object.fromEntries(currentAttrs()));
	});
	api.get("/v1/gate", async (c) => {
		enter();
		await gate;
		return c.json({ released: true });
	});
	return { api, live };
}

/** Opens an event stream and resolves once the first event arrived; destroy ends it from the client, pause stops reading. */
export function openStream(target: Target, path = "/v1/events"): Promise<{ ended: Promise<void>; destroy: () => void; pause: () => void }> {
	return new Promise((resolve, reject) => {
		const req = request(`${target.url}${path}`, { agent: target.agent }, (res) => {
			const ended = new Promise<void>((done) => {
				res.on("end", done);
				res.on("close", done);
				res.on("error", () => done());
			});
			res.once("data", () => resolve({ ended, destroy: () => req.destroy(), pause: () => res.pause() }));
		});
		req.on("error", reject);
		req.end();
	});
}

/** The child's prefix for testEnv. */
export const PREFIX = "HTTPSERVER_TEST";
/** A child still running after this is killed. */
export const CHILD_DEADLINE_MS = 25_000;

export type Child = { proc: ChildProcess; url: Promise<string>; exit: Promise<number | null>; logsDir: string; remove: () => void };

/** Starts cmd with its folders under a temp dir and LOG_OUTPUT=file; url settles at the READY line. */
export function startChild(cmd: string[], vars: Record<string, string>): Child {
	const dir = mkdtempSync(join(tmpdir(), "d108-hc-"));
	const env: Record<string, string | undefined> = { ...process.env };
	for (const name of Object.keys(env)) if (name.endsWith("LOG_LEVEL") || name.endsWith("LOG_OUTPUT") || name.startsWith("OTEL_")) delete env[name];
	for (const name of Object.keys(NO_LOG_ENV)) delete env[name];
	const proc = spawn(cmd[0] as string, cmd.slice(1), {
		env: { ...env, ...testEnv(PREFIX, dir), LOG_OUTPUT: "file", ...vars },
		stdio: ["ignore", "pipe", "pipe"],
	});
	const deadline = setTimeout(() => proc.kill("SIGKILL"), CHILD_DEADLINE_MS);
	let stderr = "";
	proc.stderr?.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	const exit = new Promise<number | null>((resolve) =>
		proc.on("close", (code) => {
			clearTimeout(deadline);
			resolve(code);
		}),
	);
	const url = new Promise<string>((resolve, reject) => {
		let out = "";
		proc.stdout?.on("data", (chunk: Buffer) => {
			out += chunk.toString();
			const match = /READY (\S+)\n/.exec(out);
			if (match?.[1] !== undefined) resolve(match[1]);
		});
		void exit.then((code) => reject(new Error(`the child exited with ${code} before READY: ${stderr}`)));
	});
	return { proc, url, exit, logsDir: join(dir, "logs"), remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/** The lines of every log file under dir, each with its newline. */
export function readLines(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const file of readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort()) {
		for (const line of readFileSync(join(dir, file), "utf8").split("\n")) if (line !== "") out.push(`${line}\n`);
	}
	return out;
}
