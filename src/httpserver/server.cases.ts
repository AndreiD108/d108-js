import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { streamSSE } from "hono/streaming";
import { capture, parse } from "../../test/logs.ts";
import type { Suite } from "../../test/suite.ts";
import { Failure } from "../failure/failure.ts";
import { currentAttrs, type Logger } from "../logging/logging.ts";
import { add, CALLER_ID_HEADER } from "../work/work.ts";
import { serve as serveNode } from "./node.ts";
import { buildRoot, Drain, parseAddress, Streams, serveWith } from "./server.ts";

const INTERNAL = { class: "internal", message: "unexpected internal error", next_step: "rerun once; if it repeats, report it with the command line and this error" };

/** The sample API every case serves: the shapes a handler can answer with. */
export function sampleApi(): Hono {
	const api = new Hono();
	api.get("/v1/things", (c) => c.json([{ id: 1 }]));
	api.post("/v1/things", async (c) => c.json(await c.req.json(), 201));
	api.delete("/v1/things/:id", (c) => c.body(null, 204));
	api.get("/v1/conflict", () => {
		throw new Failure("conflict", "thing 7 changed", "read it again", { details: { id: 7 } });
	});
	api.get("/v1/boom", () => {
		throw new Error("secret internal detail");
	});
	api.get("/v1/forbidden", () => {
		throw new HTTPException(403, { message: "not yours" });
	});
	api.get("/v1/teapot", () => {
		throw new HTTPException(418, { res: new Response("short and stout", { status: 418 }) });
	});
	return api;
}

function rootFor(log: Logger, cors: readonly string[] = []): Hono {
	return buildRoot(sampleApi(), { logger: log, cors, drain: new Drain(), streams: new Streams() });
}

export function cases({ describe, test, expect }: Suite): void {
	describe("httpserver root", () => {
		test("GET and HEAD /healthz answer ok with no line; POST /healthz is a 405", async () => {
			const { log, lines } = capture();
			const root = rootFor(log);
			const get = await root.request("/healthz");
			expect([get.status, await get.text()]).toEqual([200, "ok\n"]);
			const head = await root.request("/healthz", { method: "HEAD" });
			expect([head.status, await head.text()]).toEqual([200, ""]);
			expect(lines).toHaveLength(0);
			const post = await root.request("/healthz", { method: "POST" });
			expect([post.status, post.headers.get("allow")]).toEqual([405, "GET, HEAD"]);
			expect(lines).toHaveLength(1);
		});

		test("an app with typed context variables is served as it is", async () => {
			const { log } = capture();
			const api = new Hono<{ Variables: { user: string } }>();
			api.use(async (c, next) => {
				c.set("user", "ana");
				await next();
			});
			api.get("/v1/me", (c) => c.json({ user: c.get("user") }));
			const servable: (typed: typeof api) => Promise<unknown> = serveNode;
			expect(servable).toBe(serveNode);
			const root = buildRoot(api, { logger: log, cors: [], drain: new Drain(), streams: new Streams() });
			const res = await root.request("/v1/me");
			expect([res.status, await res.json()]).toEqual([200, { user: "ana" }]);
		});

		test("no route is a 404 envelope; the line has no http.route", async () => {
			const { log, lines } = capture();
			const res = await rootFor(log).request("/v1/nothing?x=1");
			expect([res.status, res.headers.get("content-type")]).toEqual([404, "application/json"]);
			expect(await res.json()).toEqual({
				class: "not_found",
				message: "no route for GET /v1/nothing",
				next_step: "check the path against the API's routes",
				details: { method: "GET", path: "/v1/nothing" },
			});
			const line = parse(lines.at(-1) as string);
			expect([line["http.response.status_code"], line["http.route"], line.outcome, line.severity_text]).toEqual([404, undefined, "ok", "INFO"]);
		});

		test("a known path with another method is a 405 with Allow, HEAD beside GET", async () => {
			const { log } = capture();
			const res = await rootFor(log).request("/v1/things", { method: "PUT" });
			expect([res.status, res.headers.get("allow")]).toEqual([405, "GET, HEAD, POST"]);
			expect(await res.json()).toEqual({
				class: "usage",
				message: "PUT is not allowed on /v1/things",
				next_step: "use one of: GET, HEAD, POST",
				details: { method: "PUT", path: "/v1/things", allow: ["GET", "HEAD", "POST"] },
			});
			const param = await rootFor(log).request("/v1/things/9", { method: "GET" });
			expect([param.status, param.headers.get("allow")]).toEqual([405, "DELETE"]);
			const headOnly = new Hono();
			headOnly.on("HEAD", "/v1/probe", (c) => c.body(null, 200));
			const probe = await buildRoot(headOnly, { logger: log, cors: [], drain: new Drain(), streams: new Streams() }).request("/v1/probe", { method: "POST" });
			expect([probe.status, probe.headers.get("allow")]).toEqual([405, "HEAD"]);
		});

		test("a malformed JSON body is a 400 usage envelope, not an exception", async () => {
			const { log, lines } = capture();
			const res = await rootFor(log).request("/v1/things", { method: "POST", body: "{bad", headers: { "Content-Type": "application/json" } });
			expect(res.status).toBe(400);
			const body = (await res.json()) as Record<string, unknown>;
			expect([body.class, body.next_step]).toEqual(["usage", "send a JSON body"]);
			expect(String(body.message)).toMatch(/^the request body is not valid JSON: /);
			const line = parse(lines.at(-1) as string);
			expect([line.outcome, line["exception.type"], line["http.route"]]).toEqual(["ok", undefined, "/v1/things"]);
			const ok = await rootFor(log).request("/v1/things", { method: "POST", body: '{"a":1}', headers: { "Content-Type": "application/json" } });
			expect([ok.status, await ok.json()]).toEqual([201, { a: 1 }]);
		});

		test("a thrown Failure is its class's status with its details; no exception on the line", async () => {
			const { log, lines } = capture();
			const res = await rootFor(log).request("/v1/conflict");
			expect([res.status, await res.json()]).toEqual([409, { class: "conflict", message: "thing 7 changed", next_step: "read it again", details: { id: 7 } }]);
			const line = parse(lines.at(-1) as string);
			expect([line.severity_text, line.outcome, line["error.type"], line["exception.type"]]).toEqual(["INFO", "ok", undefined, undefined]);
		});

		test("a thrown Error is a 500 without its message; the line has the exception", async () => {
			const { log, lines } = capture();
			const res = await rootFor(log).request("/v1/boom");
			expect([res.status, await res.json()]).toEqual([500, INTERNAL]);
			const line = parse(lines.at(-1) as string);
			expect([line.severity_text, line.outcome, line["error.type"], line["exception.message"]]).toEqual(["ERROR", "error", "internal", "secret internal detail"]);
		});

		test("an HTTPException is the envelope of its status's class, or its own response", async () => {
			const { log } = capture();
			const res = await rootFor(log).request("/v1/forbidden");
			expect([res.status, await res.json()]).toEqual([403, { class: "permission", message: "not yours", next_step: "send it as a caller that may do this" }]);
			const own = await rootFor(log).request("/v1/teapot");
			expect([own.status, await own.text()]).toEqual([418, "short and stout"]);
		});

		test("a 204 keeps no body", async () => {
			const { log } = capture();
			const res = await rootFor(log).request("/v1/things/3", { method: "DELETE" });
			expect([res.status, await res.text()]).toEqual([204, ""]);
		});

		test("the request context survives await: caller.id and added attributes on a later line", async () => {
			const { log, lines } = capture();
			const api = new Hono();
			api.get("/v1/slow", async (c) => {
				add({ step: "before" });
				await new Promise((resolve) => setTimeout(resolve, 5));
				await Promise.resolve();
				log.info("after the wait");
				return c.json(Object.fromEntries(currentAttrs()));
			});
			const root = buildRoot(api, { logger: log, cors: [], drain: new Drain(), streams: new Streams() });
			const [a, b] = await Promise.all([
				root.request("/v1/slow", { headers: { [CALLER_ID_HEADER]: "a" } }),
				root.request("/v1/slow", { headers: { [CALLER_ID_HEADER]: "b" } }),
			]);
			expect([await a.json(), await b.json()]).toEqual([
				{ "caller.id": "a", step: "before" },
				{ "caller.id": "b", step: "before" },
			]);
			const after = lines.map(parse).filter((l) => l.body === "after the wait");
			expect(after.map((l) => l["caller.id"]).sort()).toEqual(["a", "b"]);
		});
	});

	describe("httpserver CORS", () => {
		test("an allowed origin is echoed with Vary on every answer, an error too", async () => {
			const { log } = capture();
			const root = rootFor(log, ["https://app.example"]);
			const ok = await root.request("/v1/things", { headers: { Origin: "https://app.example" } });
			expect([ok.headers.get("access-control-allow-origin"), ok.headers.get("vary")]).toEqual(["https://app.example", "Origin"]);
			const missing = await root.request("/v1/none", { headers: { Origin: "https://app.example" } });
			expect([missing.status, missing.headers.get("access-control-allow-origin")]).toEqual([404, "https://app.example"]);
			const other = await root.request("/v1/things", { headers: { Origin: "https://evil.example" } });
			expect(other.headers.get("access-control-allow-origin")).toBe(null);
		});

		test("a preflight from an allowed origin is a 204 with the methods and the asked headers, logged", async () => {
			const { log, lines } = capture();
			const res = await rootFor(log, ["https://app.example"]).request("/v1/things", {
				method: "OPTIONS",
				headers: { Origin: "https://app.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "Content-Type, Caller-Id" },
			});
			expect(res.status).toBe(204);
			expect(res.headers.get("access-control-allow-headers")).toBe("Content-Type, Caller-Id");
			expect(String(res.headers.get("access-control-allow-methods"))).toContain("POST");
			expect(res.headers.get("access-control-max-age")).toBe("600");
			expect(parse(lines.at(-1) as string)["http.response.status_code"]).toBe(204);
		});

		test("* allows every origin and echoes it; no list means no CORS headers", async () => {
			const { log } = capture();
			const star = await rootFor(log, ["*"]).request("/v1/things", { headers: { Origin: "https://any.example" } });
			expect(star.headers.get("access-control-allow-origin")).toBe("https://any.example");
			const none = await rootFor(log).request("/v1/things", { headers: { Origin: "https://any.example" } });
			expect(none.headers.get("access-control-allow-origin")).toBe(null);
		});
	});

	describe("httpserver parts", () => {
		test("parseAddress: host:port and [v6]:port; anything else is a usage Failure", () => {
			expect(parseAddress("127.0.0.1:0")).toEqual({ hostname: "127.0.0.1", port: 0 });
			expect(parseAddress("[::1]:8080")).toEqual({ hostname: "::1", port: 8080 });
			expect(parseAddress("localhost:65535")).toEqual({ hostname: "localhost", port: 65535 });
			for (const bad of ["8080", ":80", "host:", "host:65536", "::1:80", "host:80x"]) {
				let caught: unknown;
				try {
					parseAddress(bad);
				} catch (error) {
					caught = error;
				}
				expect([bad, caught instanceof Failure && caught.class]).toEqual([bad, "usage"]);
			}
		});

		test("Drain: idle settles at once, when the last handler leaves, or at the bound", async () => {
			const drain = new Drain();
			await drain.idle(10_000);
			drain.enter();
			drain.enter();
			let settled = false;
			const idle = drain.idle(10_000).then(() => {
				settled = true;
			});
			drain.leave();
			await Promise.resolve();
			expect(settled).toBe(false);
			drain.leave();
			await idle;
			drain.enter();
			const started = performance.now();
			await drain.idle(30);
			expect(performance.now() - started).toBeGreaterThanOrEqual(25);
		});

		test("an event stream ends cleanly at end(): the handler sees aborted; a later one ends at once", async () => {
			const { log } = capture();
			const streams = new Streams();
			let aborted = false;
			const api = new Hono();
			api.get("/v1/events", (c) =>
				streamSSE(c, async (stream) => {
					while (!stream.aborted) {
						await stream.writeSSE({ data: "tick" });
						await stream.sleep(5);
					}
					aborted = true;
				}),
			);
			api.get("/v1/text", (c) => c.text("plain"));
			const root = buildRoot(api, { logger: log, cors: [], drain: new Drain(), streams });
			const plain = await root.request("/v1/text");
			expect(await plain.text()).toBe("plain");
			const res = await root.request("/v1/events");
			const reader = (res.body as ReadableStream<Uint8Array>).getReader();
			expect((await reader.read()).done).toBe(false);
			streams.end();
			let done = false;
			while (!done) done = (await reader.read()).done;
			for (let i = 0; i < 50 && !aborted; i++) await new Promise((resolve) => setTimeout(resolve, 5));
			expect(aborted).toBe(true);
			const late = await root.request("/v1/events");
			expect((await late.text()).length).toBeLessThanOrEqual("data: tick\n\n".length);
		});

		test("serve refuses no logger, both address and socket, and routes on the Node entry", async () => {
			const refused = async (body: () => Promise<unknown>) => {
				try {
					await body();
				} catch (error) {
					return error;
				}
			};
			const listen = () => Promise.reject(new Error("not reached"));
			expect(await refused(() => serveWith(listen, new Hono(), {}))).toBeInstanceOf(TypeError);
			const { log } = capture();
			expect(await refused(() => serveWith(listen, new Hono(), { logger: log, address: "127.0.0.1:0", socket: "/tmp/x.sock" }))).toBeInstanceOf(TypeError);
			expect(await refused(() => serveNode(new Hono(), { logger: log, routes: { "/": new Response("page") } }))).toBeInstanceOf(TypeError);
		});
	});
}
