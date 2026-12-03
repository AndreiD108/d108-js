import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { capture, parse } from "../../test/logs.ts";
import { attrText, PARENT, PARENT_SPAN, PARENT_TRACE, withTracer } from "../../test/otel.ts";
import type { Suite } from "../../test/suite.ts";
import type { Logger } from "../logging/logging.ts";
import { CALLER_ID_HEADER, httpUnit } from "./http.ts";
import { add } from "./unit.ts";

/** An app with the middleware first and no console print on an error. */
function appWith(log: Logger, now?: () => number): Hono {
	const app = new Hono();
	app.use(httpUnit({ logger: log, now }));
	app.onError((_, c) => c.text("internal server error", 500));
	return app;
}

export function cases({ describe, test, expect }: Suite): void {
	describe("httpUnit", () => {
		test("an ok request: the route pattern, caller.id on every line, request.handled at INFO", async () => {
			const { log, lines } = capture();
			let calls = 0;
			const app = appWith(log, () => (calls++ === 0 ? 0 : 42));
			app.get("/search/:q", (c) => {
				add({ hits: 3 });
				log.info("searching");
				return c.text("x", 202);
			});
			const res = await app.request("/search/abc", { headers: { [CALLER_ID_HEADER]: "session-7" } });
			expect(res.status).toBe(202);
			const [inside, run] = lines.map(parse);
			expect(lines).toHaveLength(2);
			expect([inside?.body, inside?.["caller.id"]]).toEqual(["searching", "session-7"]);
			expect(run?.event_name).toBe("request.handled");
			expect(run?.severity_text).toBe("INFO");
			expect([run?.["http.request.method"], run?.["http.route"], run?.["http.response.status_code"], run?.duration_ms, run?.outcome]).toEqual([
				"GET",
				"/search/:q",
				202,
				42,
				"ok",
			]);
			expect([run?.["caller.id"], run?.hits]).toEqual(["session-7", 3]);
			for (const key of ["exception.type", "error.type", "trace_id"]) expect(run?.[key]).toBeUndefined();
		});

		test("a route of a mounted app is its full pattern", async () => {
			const { log, lines } = capture();
			const app = appWith(log);
			const api = new Hono();
			api.get("/items/:id", (c) => c.text("x"));
			app.route("/api", api);
			await app.request("/api/items/9");
			expect(parse(lines.at(-1) as string)["http.route"]).toBe("/api/items/:id");
		});

		test("an exception is a 500 with outcome error, error.type internal and exception.*", async () => {
			const { log, lines } = capture();
			const app = appWith(log);
			app.post("/do", () => {
				throw new Error("boom");
			});
			const res = await app.request("/do", { method: "POST" });
			expect(res.status).toBe(500);
			const run = parse(lines.at(-1) as string);
			expect([run.severity_text, run["http.response.status_code"], run.outcome, run["error.type"], run["exception.message"]]).toEqual([
				"ERROR",
				500,
				"error",
				"internal",
				"boom",
			]);
			expect(run["http.route"]).toBe("/do");
			expect(String(run["exception.stacktrace"])).toContain("http.cases.ts");
		});

		test("a thrown non-Error is answered with 500 and logged as an error", async () => {
			const { log, lines } = capture();
			const app = appWith(log);
			app.get("/str", () => {
				throw "plain";
			});
			const res = await app.request("/str");
			expect(res.status).toBe(500);
			expect(res.headers.get("content-type")).toBe("application/json");
			expect(await res.json()).toEqual({
				class: "internal",
				message: "unexpected internal error",
				next_step: "rerun once; if it repeats, report it with the command line and this error",
			});
			const run = parse(lines.at(-1) as string);
			expect([run["http.response.status_code"], run.outcome, run["exception.message"]]).toEqual([500, "error", "thrown: plain"]);
		});

		test("an error onError answers below 500 is a response: outcome ok, no exception", async () => {
			const { log, lines } = capture();
			const app = appWith(log);
			app.onError((_, c) => c.text("gone", 404));
			app.get("/gone", () => {
				throw new Error("not here");
			});
			expect((await app.request("/gone")).status).toBe(404);
			const run = parse(lines.at(-1) as string);
			expect([run.severity_text, run.outcome, run["exception.type"], run["error.type"]]).toEqual(["INFO", "ok", undefined, undefined]);
		});

		test("a thrown value with no string form is answered with 500 and logged", async () => {
			const { log, lines } = capture();
			const app = appWith(log);
			app.get("/bare", () => {
				throw Object.create(null);
			});
			expect((await app.request("/bare")).status).toBe(500);
			const run = parse(lines.at(-1) as string);
			expect([run["http.response.status_code"], run.outcome, run["exception.message"]]).toEqual([500, "error", "thrown: [object Object]"]);
		});

		test("an HTTPException is its response: its status, no exception", async () => {
			const { log, lines } = capture();
			const app = appWith(log);
			app.onError((error, c) => (error instanceof HTTPException ? error.getResponse() : c.text("internal server error", 500)));
			app.get("/no", () => {
				throw new HTTPException(403, { message: "no" });
			});
			expect((await app.request("/no")).status).toBe(403);
			const run = parse(lines.at(-1) as string);
			expect([run.severity_text, run["http.response.status_code"], run.outcome, run["exception.type"], run["error.type"]]).toEqual([
				"INFO",
				403,
				"ok",
				undefined,
				undefined,
			]);
		});

		test("a 5xx status is outcome error with no exception", async () => {
			const { log, lines } = capture();
			const app = appWith(log);
			app.get("/", (c) => c.text("down", 503));
			await app.request("/");
			const run = parse(lines.at(-1) as string);
			expect([run.severity_text, run.outcome, run["exception.type"], run["error.type"]]).toEqual(["ERROR", "error", undefined, undefined]);
		});

		test("a client gone before the handler finished is outcome cancelled at WARN", async () => {
			const { log, lines } = capture();
			const app = appWith(log);
			const controller = new AbortController();
			app.get("/", (c) => {
				controller.abort();
				return c.text("late");
			});
			await app.request(new Request("http://localhost/", { signal: controller.signal }));
			const run = parse(lines.at(-1) as string);
			expect([run.severity_text, run.outcome]).toEqual(["WARN", "cancelled"]);
		});

		test("no matching route: 404 and no http.route", async () => {
			const { log, lines } = capture();
			const app = appWith(log);
			app.get("/x", (c) => c.text("x"));
			expect((await app.request("/missing")).status).toBe(404);
			const run = parse(lines.at(-1) as string);
			expect([run["http.response.status_code"], run["http.route"], run.outcome]).toEqual([404, undefined, "ok"]);
		});

		test("continues the traceparent header: lines carry the trace and the server span's id", async () => {
			await withTracer(async (spans) => {
				const { log, lines } = capture();
				const app = appWith(log);
				app.get("/x", (c) => {
					log.info("in");
					return c.text("x");
				});
				await app.request("/x", { headers: { traceparent: PARENT } });
				const [span] = spans();
				expect(spans()).toHaveLength(1);
				expect(span?.kind).toBe(SpanKind.SERVER);
				expect(span?.parentSpanContext?.spanId).toBe(PARENT_SPAN);
				for (const line of lines.map(parse)) {
					expect(line.trace_id).toBe(PARENT_TRACE);
					expect(line.span_id).toBe(span?.spanContext().spanId);
				}
			});
		});

		test("the span is named method and route and carries the line's attributes", async () => {
			await withTracer(async (spans) => {
				const { log, lines } = capture();
				const app = appWith(log);
				app.post("/items/:id", (c) => c.text("made", 201));
				app.get("/fail", () => {
					throw new Error("boom");
				});
				await app.request("/items/9", { method: "POST", headers: { [CALLER_ID_HEADER]: "c1" } });
				await app.request("/fail");
				await app.request("/nowhere");
				const [made, failed, nowhere] = spans();
				expect(made?.name).toBe("POST /items/:id");
				const run = parse(lines[0] as string);
				const attrs = attrText(made?.attributes ?? {});
				for (const key of ["http.request.method", "http.route", "http.response.status_code", "outcome", "caller.id", "duration_ms"]) {
					expect([key, attrs[key]]).toEqual([key, String(run[key])]);
				}
				expect(made?.status.code).toBe(SpanStatusCode.UNSET);
				expect(failed?.name).toBe("GET /fail");
				expect(failed?.status.code).toBe(SpanStatusCode.ERROR);
				expect(failed?.events.map((e) => e.name)).toEqual(["exception"]);
				expect(nowhere?.name).toBe("GET");
			});
		});

		test("units at once keep their own caller.id and span", async () => {
			await withTracer(async (spans) => {
				const { log, lines } = capture();
				const app = appWith(log);
				app.get("/w/:n", async (c) => {
					await new Promise((resolve) => setTimeout(resolve, 24 - Number(c.req.param("n"))));
					log.info("done");
					return c.text("x");
				});
				await Promise.all(Array.from({ length: 24 }, (_, n) => app.request(`/w/${n}`, { headers: { [CALLER_ID_HEADER]: `c${n}` } })));
				const byCaller = new Map(spans().map((s) => [String(s.attributes["caller.id"]), s.spanContext().spanId]));
				const inside = lines.map(parse).filter((l) => l.body === "done");
				expect(inside).toHaveLength(24);
				for (const line of inside) expect(line.span_id).toBe(byCaller.get(String(line["caller.id"])));
			});
		});
	});
}
