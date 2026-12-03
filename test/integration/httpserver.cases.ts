// The HTTP server on real listeners: the in-memory case set over TCP and the Unix socket on each
// entry this runtime loads, the fixture's stream and upload cases, stop with a running request and
// with an open stream; then a server under run in a child (and once as a compiled Bun binary):
// exit codes, a page route, every line through logcheck.
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkLines, findLogcheck } from "../../src/contracttest/contracttest.ts";
import { Failure } from "../../src/failure/failure.ts";
import { socketAgent, socketFetch } from "../../src/socket/socket.ts";
import { compileWithBun, onPath } from "../children.ts";
import { withTempDir } from "../helpers.ts";
import { capture, type Parsed, parse } from "../logs.ts";
import type { Suite } from "../suite.ts";
import { ENTRIES, liveApi, openStream, readLines, type Serve, send, startChild, type Target, partialUpload, tempSocket, upload } from "./httpserver-wire.ts";

const CHILD = fileURLToPath(new URL("./httpserver-child.ts", import.meta.url));
const INTERNAL = { class: "internal", message: "unexpected internal error", next_step: "rerun once; if it repeats, report it with the command line and this error" };
const JSON_BODY = { "Content-Type": "application/json" };
const ORIGIN = "https://app.example";

type Running = { target: Target; lines: string[]; live: ReturnType<typeof liveApi>["live"]; stop: () => Promise<void>; socket?: string };

/** Serves liveApi on the entry over the transport while body runs, then stops it. */
async function withServer(serve: Serve, transport: string, body: (running: Running) => Promise<void>): Promise<void> {
	const { log, lines } = capture();
	const { api, live } = liveApi();
	const sock = transport === "socket" ? tempSocket() : undefined;
	try {
		const server = await serve(api, { logger: log, graceMs: 2000, cors: [ORIGIN], ...(sock === undefined ? { address: "127.0.0.1:0" } : { socket: sock.path }) });
		const target = sock === undefined ? { url: server.url } : { url: server.url, agent: socketAgent(sock.path, "start the test server") };
		try {
			await body({ target, lines, live, stop: () => server.stop(), ...(sock === undefined ? {} : { socket: sock.path }) });
		} finally {
			await server.stop();
			target.agent?.destroy();
		}
	} finally {
		sock?.remove();
	}
}

const json = (reply: { body: string }) => JSON.parse(reply.body) as unknown;

export function cases({ describe, test, expect }: Suite): void {
	const noLogcheck = findLogcheck() === undefined;
	for (const [entry, serve] of ENTRIES) {
		for (const transport of ["tcp", "socket"]) {
			describe(`httpserver ${entry} entry over ${transport}`, () => {
				test("the case set over the wire", () =>
					withServer(serve, transport, async ({ target }) => {
						const healthz = await send(target, "/healthz");
						expect([healthz.status, healthz.body]).toEqual([200, "ok\n"]);
						const head = await send(target, "/v1/things", { method: "HEAD" });
						expect([head.status, head.body]).toEqual([200, ""]);
						const missing = await send(target, "/v1/nothing");
						expect([missing.status, (json(missing) as { class: string }).class]).toEqual([404, "not_found"]);
						const put = await send(target, "/v1/things", { method: "PUT" });
						expect([put.status, put.headers.allow]).toEqual([405, "GET, HEAD, POST"]);
						const bad = await send(target, "/v1/things", { method: "POST", body: "{bad", headers: JSON_BODY });
						expect([bad.status, (json(bad) as { class: string }).class]).toEqual([400, "usage"]);
						const created = await send(target, "/v1/things", { method: "POST", body: '{"a":1}', headers: JSON_BODY });
						expect([created.status, json(created)]).toEqual([201, { a: 1 }]);
						const conflict = await send(target, "/v1/conflict");
						expect([conflict.status, json(conflict)]).toEqual([409, { class: "conflict", message: "thing 7 changed", next_step: "read it again", details: { id: 7 } }]);
						const boom = await send(target, "/v1/boom");
						expect([boom.status, json(boom)]).toEqual([500, INTERNAL]);
						const forbidden = await send(target, "/v1/forbidden");
						expect(forbidden.status).toBe(403);
						const deleted = await send(target, "/v1/things/3", { method: "DELETE" });
						expect([deleted.status, deleted.body]).toEqual([204, ""]);
						const cookies = await send(target, "/v1/cookies");
						expect(cookies.headers["set-cookie"]).toEqual(["a=1", "b=2"]);
						const preflight = await send(target, "/v1/things", { method: "OPTIONS", headers: { Origin: ORIGIN, "Access-Control-Request-Method": "POST" } });
						expect([preflight.status, preflight.headers["access-control-allow-origin"]]).toEqual([204, ORIGIN]);
						const allowed = await send(target, "/v1/things", { headers: { Origin: ORIGIN } });
						expect([allowed.headers["access-control-allow-origin"], allowed.headers.vary]).toEqual([ORIGIN, "Origin"]);
						const other = await send(target, "/v1/things", { headers: { Origin: "https://other.example" } });
						expect(other.headers["access-control-allow-origin"]).toBeUndefined();
					}));

				test("the request context survives await: parallel callers keep their caller.id and trace", () =>
					withServer(serve, transport, async ({ target, lines }) => {
						const traces = ["0af7651916cd43dd8448eb211c80319c", "1bf7651916cd43dd8448eb211c80319d"];
						const replies = await Promise.all(
							traces.map((trace, i) => send(target, "/v1/context", { headers: { "Caller-Id": `caller-${i}`, traceparent: `00-${trace}-b7ad6b7169203331-01` } })),
						);
						expect(replies.map((r) => (json(r) as Record<string, unknown>)["caller.id"])).toEqual(["caller-0", "caller-1"]);
						const after = lines.map(parse).filter((l) => l.body === "after the wait");
						expect(after.map((l) => [l["caller.id"], l.trace_id]).sort()).toEqual([
							["caller-0", traces[0]],
							["caller-1", traces[1]],
						]);
					}));

				test("a client that stops reading holds the stream's writes; going away ends the handler", () =>
					withServer(serve, transport, async ({ target, live }) => {
						const stream = await openStream(target, "/v1/flood");
						stream.pause();
						const settle = async () => {
							let last = -1;
							for (let i = 0; i < 100 && live.floodWritten !== last; i++) {
								last = live.floodWritten;
								await new Promise((resolve) => setTimeout(resolve, 100));
							}
							return live.floodWritten;
						};
						const held = await settle();
						await new Promise((resolve) => setTimeout(resolve, 300));
						expect(live.floodWritten).toBe(held);
						expect(held).toBeLessThanOrEqual(2000);
						stream.destroy();
						const until = Date.now() + 3000;
						while (!live.floodEnded && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
						expect(live.floodEnded).toBe(true);
					}), 20_000);

				test.skipIf(noLogcheck)("the request lines pass logcheck [missing: logcheck on PATH]", () =>
					withServer(serve, transport, async ({ target, lines }) => {
						for (const path of ["/v1/things", "/v1/nothing", "/v1/boom", "/v1/conflict"]) await send(target, path);
						await send(target, "/v1/things", { method: "PATCH" });
						expect(lines).toHaveLength(5);
						checkLines(lines);
					}));

				test("an upload over its limit is refused early, and the next request is answered", () =>
					withServer(serve, transport, async ({ target, live, lines }) => {
						const small = await send(target, "/v1/upload", { method: "POST", body: "x".repeat(100) });
						expect([small.status, json(small)]).toEqual([200, { size: 100 }]);
						const big = await upload(target, "/v1/upload", 4 * 1024 * 1024);
						// Over a socket the server's close after its early 413 can fail a write before
						// the client read the 413 (status 0); the server's line still shows the 413.
						if (transport === "tcp") expect(big.status).toBe(413);
						else expect([0, 413].includes(big.status)).toBe(true);
						const statuses = lines.map(parse).map((l) => l["http.response.status_code"]);
						expect(statuses).toEqual([200, 413]);
						const early = await partialUpload(target, "/v1/upload", 4 * 1024 * 1024);
						expect([early.status, json(early)]).toEqual([413, { class: "usage", message: "the body is over 1024 bytes", next_step: "send less" }]);
						expect(live.uploadChunks).toBeLessThanOrEqual(200);
						expect((await send(target, "/healthz")).status).toBe(200);
					}));

				test("a client that goes away stops the stream's handler", () =>
					withServer(serve, transport, async ({ target, live, lines }) => {
						const stream = await openStream(target);
						stream.destroy();
						const until = Date.now() + 3000;
						while (!live.streamEnded && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
						expect(live.streamEnded).toBe(true);
						expect(lines.map(parse).filter((l) => l["http.route"] === "/v1/events")).toHaveLength(1);
					}));

				test("stop waits for a running request, which completes", () =>
					withServer(serve, transport, async ({ target, live, stop }) => {
						const reply = send(target, "/v1/gate");
						await live.entered;
						let stopped = false;
						const stopping = stop().then(() => {
							stopped = true;
						});
						await new Promise((resolve) => setTimeout(resolve, 200));
						expect(stopped).toBe(false);
						live.release();
						const done = await reply;
						expect([done.status, json(done)]).toEqual([200, { released: true }]);
						await stopping;
					}));

				test("stop with an open stream ends the stream and settles at once", () =>
					withServer(serve, transport, async ({ target, live, stop }) => {
						const stream = await openStream(target);
						const started = performance.now();
						await stop();
						await stream.ended;
						expect(performance.now() - started).toBeLessThanOrEqual(1000);
						const until = Date.now() + 2000;
						while (!live.streamEnded && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
						expect(live.streamEnded).toBe(true);
					}));

				if (transport === "socket") {
					test("the socket is 0600 while it serves and gone after stop", () =>
						withServer(serve, transport, async ({ socket, stop }) => {
							const path = socket as string;
							expect(lstatSync(path).mode & 0o777).toBe(0o600);
							await stop();
							let gone = false;
							try {
								lstatSync(path);
							} catch {
								gone = true;
							}
							expect(gone).toBe(true);
						}));
				} else {
					test("an address in use is a conflict failure", () =>
						withServer(serve, transport, async ({ target }) => {
							const { log } = capture();
							let caught: unknown;
							try {
								await serve(liveApi().api, { logger: log, address: target.url.replace("http://", "") });
							} catch (error) {
								caught = error;
							}
							expect(caught instanceof Failure && caught.class).toBe("conflict");
						}));
				}
			});
		}
	}

	test.skipIf(process.versions.bun === undefined)("socketFetch reaches the server over the socket [missing: Bun runtime]", () =>
		withServer(ENTRIES[0]?.[1] as Serve, "socket", async ({ socket }) => {
			const fetchSocket = socketFetch(socket as string, "start the test server");
			const res = await fetchSocket("http://app/v1/things");
			expect([res.status, await res.json()]).toEqual([200, [{ id: 1 }]]);
		}),
	);

	describe("httpserver under run in a child", () => {
		const runtimes: [string, string[], string][] = ENTRIES.map(([entry]) => [entry, [process.execPath, CHILD], entry]);
		const scenario = (name: string, body: () => Promise<void>, timeoutMs = 30_000) =>
			test.skipIf(noLogcheck)(`${name} [missing: logcheck on PATH]`, body, timeoutMs);

		for (const [entry, cmd] of runtimes) {
			scenario(`${entry} entry: app.stop with an open stream exits 0 at once, not forced`, () => streamThenStop(cmd, { D108_HTTP_ENTRY: entry }));
			scenario(`${entry} entry on a socket: SIGTERM with an open stream exits 143, not forced`, () => streamThenSignal(cmd, entry));
			scenario(`${entry} entry: SIGTERM during a request lets it finish, then exits 143`, () => slowThenSignal(cmd, entry));
		}

		const bun = onPath("bun");
		test.skipIf(noLogcheck || bun === undefined)("a compiled Bun binary: the stream stop, the drain at SIGTERM and a page route [missing: logcheck or bun on PATH]", () =>
			withTempDir(async (dir) => {
				const binary = compileWithBun(CHILD, join(dir, "httpserver-child"));
				await streamThenStop([binary], { D108_HTTP_ENTRY: "bun" });
				await slowThenSignal([binary], "bun");
				await pageRoute([binary]);
			}),
		60_000);

		test.skipIf(noLogcheck || process.versions.bun === undefined)("bun entry: a page in routes answers ahead of the app [missing: logcheck or Bun runtime]", () =>
			pageRoute([process.execPath, CHILD]),
		);

		async function finish(child: ReturnType<typeof startChild>): Promise<{ code: number | null; lines: Parsed[] }> {
			try {
				const code = await child.exit;
				const raw = readLines(child.logsDir);
				checkLines(raw);
				return { code, lines: raw.map(parse) };
			} finally {
				child.remove();
			}
		}

		const stopLine = (lines: Parsed[]) => lines.find((l) => l.event_name === "process.stop") ?? {};

		async function streamThenStop(cmd: string[], vars: Record<string, string>): Promise<void> {
			const child = startChild(cmd, vars);
			const target = { url: await child.url };
			await openStream(target);
			const started = performance.now();
			expect((await send(target, "/v1/stop", { method: "POST" })).status).toBe(202);
			const { code, lines } = await finish(child);
			expect([code, stopLine(lines).reason]).toEqual([0, "app"]);
			expect(performance.now() - started).toBeLessThanOrEqual(3000);
			expect(lines.some((l) => l.body === "stream aborted")).toBe(true);
		}

		async function streamThenSignal(cmd: string[], entry: string): Promise<void> {
			const sock = tempSocket();
			try {
				const child = startChild(cmd, { D108_HTTP_ENTRY: entry, D108_HTTP_SOCKET: sock.path });
				const url = await child.url;
				const agent = socketAgent(sock.path, "start the child");
				await openStream({ url, agent });
				const started = performance.now();
				child.proc.kill("SIGTERM");
				const { code, lines } = await finish(child);
				agent.destroy();
				expect([code, stopLine(lines).reason, stopLine(lines).signal]).toEqual([143, "signal", "SIGTERM"]);
				expect(performance.now() - started).toBeLessThanOrEqual(3000);
			} finally {
				sock.remove();
			}
		}

		async function slowThenSignal(cmd: string[], entry: string): Promise<void> {
			const child = startChild(cmd, { D108_HTTP_ENTRY: entry });
			const target = { url: await child.url };
			const reply = send(target, "/v1/slow");
			await new Promise((resolve) => setTimeout(resolve, 150));
			child.proc.kill("SIGTERM");
			const done = await reply;
			expect([done.status, json(done)]).toEqual([200, { done: true }]);
			const { code, lines } = await finish(child);
			expect([code, stopLine(lines).reason]).toEqual([143, "signal"]);
			const handled = lines.find((l) => l.event_name === "request.handled");
			expect([handled?.["http.route"], handled?.["http.response.status_code"]]).toEqual(["/v1/slow", 200]);
		}

		async function pageRoute(cmd: string[]): Promise<void> {
			const child = startChild(cmd, { D108_HTTP_ENTRY: "bun", D108_HTTP_PAGE: "1" });
			const target = { url: await child.url };
			const page = await send(target, "/");
			expect(page.status).toBe(200);
			expect(page.body).toContain("served by Bun routes");
			expect((await send(target, "/healthz")).body).toBe("ok\n");
			expect((await send(target, "/v1/things")).status).toBe(200);
			child.proc.kill("SIGTERM");
			const { code, lines } = await finish(child);
			expect(code).toBe(143);
			expect(lines.filter((l) => l.event_name === "request.handled").map((l) => l["http.route"])).toEqual(["/v1/things"]);
		}
	});
}
