import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { rejection, withEnv } from "../../test/helpers.ts";
import { capture, parse } from "../../test/logs.ts";
import { attrText, NO_TRACE_ENV, PARENT, PARENT_SPAN, PARENT_TRACE, withTracer } from "../../test/otel.ts";
import type { Suite } from "../../test/suite.ts";
import { Failure } from "../failure/failure.ts";
import { withAttrs, withLogger } from "../logging/logging.ts";
import { add, command, outcomeOf, request, TRACER_NAME } from "./unit.ts";

/** A clock that reads start, then start + ms. */
function ticks(ms: number): () => number {
	let calls = 0;
	return () => (calls++ === 0 ? 1000 : 1000 + ms);
}

export function cases({ describe, test, expect }: Suite): void {
	describe("command", () => {
		test("an ok run writes its lines with the unit's attributes, then command.run at INFO", async () => {
			const { log, lines } = capture();
			const got = await withEnv(NO_TRACE_ENV, () =>
				command(
					"index rebuild",
					["--force", "--verbose"],
					() => {
						add({ "index.size": 12 });
						log.info("working");
						return "result";
					},
					{ logger: log, now: ticks(8123) },
				),
			);
			expect(got).toBe("result");
			expect(lines).toHaveLength(2);
			const [inside, run] = lines.map(parse);
			expect(inside?.body).toBe("working");
			expect(inside?.command).toBe("index rebuild");
			expect(inside?.["index.size"]).toBe(12);
			expect(inside?.trace_id).toBeUndefined();
			expect(run?.event_name).toBe("command.run");
			expect(run?.severity_text).toBe("INFO");
			expect(run?.command).toBe("index rebuild");
			expect(run?.["args.flags"]).toBe("--force --verbose");
			expect(run?.duration_ms).toBe(8123);
			expect(run?.exit_code).toBe(0);
			expect(run?.outcome).toBe("ok");
			expect(run?.["index.size"]).toBe(12);
			for (const key of ["error.type", "exception.type", "exception.message", "trace_id", "span_id"]) expect(run?.[key]).toBeUndefined();
		});

		test("a classed failure is outcome error at ERROR with its exit code and class, and is thrown again", async () => {
			const { log, lines } = capture();
			const failure = new Failure("remote", "the server said no", "retry");
			const thrown = await rejection(
				command(
					"sync",
					[],
					() => {
						throw failure;
					},
					{ logger: log },
				),
			);
			expect(thrown).toBe(failure);
			const run = parse(lines.at(-1) as string);
			expect(run.severity_text).toBe("ERROR");
			expect(run["args.flags"]).toBe("");
			expect(run.exit_code).toBe(7);
			expect(run.outcome).toBe("error");
			expect(run["error.type"]).toBe("remote");
			expect(run["exception.type"]).toBe("Failure");
			expect(run["exception.message"]).toBe("the server said no");
		});

		test("an unclassed error is internal with exit code 1; a thrown string becomes its message", async () => {
			const { log, lines } = capture();
			await rejection(command("sync", [], () => Promise.reject(new Error("boom")), { logger: log }));
			let run = parse(lines.at(-1) as string);
			expect(run.exit_code).toBe(1);
			expect(run["error.type"]).toBe("internal");
			expect(run["exception.message"]).toBe("boom");
			expect(
				await rejection(
					command(
						"sync",
						[],
						() => {
							throw "plain";
						},
						{ logger: log },
					),
				),
			).toBe("plain");
			run = parse(lines.at(-1) as string);
			expect(run["exception.message"]).toBe("thrown: plain");
		});

		test("a thrown value with no string form ends the unit and its span, and is thrown again", async () => {
			await withTracer(async (spans) => {
				const { log, lines } = capture();
				const bare = Object.create(null);
				const thrown = await rejection(
					command(
						"sync",
						[],
						() => {
							throw bare;
						},
						{ logger: log },
					),
				);
				expect(thrown).toBe(bare);
				const run = parse(lines.at(-1) as string);
				expect([run.event_name, run.outcome, run["error.type"], run["exception.message"]]).toEqual(["command.run", "error", "internal", "thrown: [object Object]"]);
				expect(spans()).toHaveLength(1);
			});
		});

		test("a thrown undefined is an internal error on the line and is thrown again as undefined", async () => {
			const { log, lines } = capture();
			const thrown = await rejection(
				command(
					"sync",
					[],
					() => {
						throw undefined;
					},
					{ logger: log },
				),
			);
			expect(thrown).toBeUndefined();
			const run = parse(lines.at(-1) as string);
			expect([run.outcome, run.exit_code, run["error.type"], run["exception.message"]]).toEqual(["error", 1, "internal", "thrown: undefined"]);
		});

		test("an abort is outcome cancelled at WARN with exit code 130 and no exception", async () => {
			const { log, lines } = capture();
			const controller = new AbortController();
			controller.abort();
			await rejection(command("tail", [], () => Promise.reject(controller.signal.reason), { logger: log }));
			const run = parse(lines.at(-1) as string);
			expect(run.severity_text).toBe("WARN");
			expect(run.exit_code).toBe(130);
			expect(run.outcome).toBe("cancelled");
			expect(run["error.type"]).toBe("cancelled");
			expect(run["exception.type"]).toBeUndefined();
		});

		test("the logger comes from withLogger, and the body sees it; with neither the call throws", async () => {
			const { log, lines } = capture();
			await withLogger(log, () => command("x", [], () => undefined));
			expect(parse(lines[0] as string).event_name).toBe("command.run");
			expect(() => command("x", [], () => undefined)).toThrow(/no logger/);
		});

		test("continues TRACEPARENT and TRACESTATE from the environment as a child span", async () => {
			await withTracer(async (spans) => {
				const { log, lines } = capture();
				await withEnv({ TRACEPARENT: PARENT, TRACESTATE: "vendor=x" }, () => command("child", [], () => log.info("inside"), { logger: log }));
				const [span] = spans();
				expect(spans()).toHaveLength(1);
				expect(span?.parentSpanContext?.spanId).toBe(PARENT_SPAN);
				expect(span?.parentSpanContext?.isRemote).toBe(true);
				expect(span?.spanContext().traceState?.serialize()).toBe("vendor=x");
				for (const line of lines.map(parse)) {
					expect(line.trace_id).toBe(PARENT_TRACE);
					expect(line.span_id).toBe(span?.spanContext().spanId);
				}
			});
		});

		test("a unit inside an active span is its child and ignores TRACEPARENT", async () => {
			await withTracer(async (spans) => {
				const { log } = capture();
				const outer = trace.getTracer("t").startSpan("outer");
				await withEnv({ TRACEPARENT: PARENT }, () =>
					trace.getTracer("t").startActiveSpan("outer-active", (active) => command("inner", [], () => active.end(), { logger: log })),
				);
				outer.end();
				const inner = spans().find((s) => s.name === "inner");
				const parent = spans().find((s) => s.name === "outer-active");
				expect(inner?.parentSpanContext?.spanId).toBe(parent?.spanContext().spanId);
			});
		});

		test("with tracing off a TRACEPARENT parent still gives the lines its ids", async () => {
			const { log, lines } = capture();
			await withEnv({ TRACEPARENT: PARENT }, () => command("child", [], () => log.info("inside"), { logger: log }));
			for (const line of lines.map(parse)) {
				expect(line.trace_id).toBe(PARENT_TRACE);
				expect(line.span_id).toBe(PARENT_SPAN);
			}
		});

		test("the span is a root named after the command and carries the event line's attributes", async () => {
			await withTracer(async (spans) => {
				const { log, lines } = capture();
				await rejection(
					withEnv(NO_TRACE_ENV, () =>
						withAttrs({ inherited: "yes" }, () =>
							command(
								"index rebuild",
								["--force"],
								() => {
									add({ "index.size": 12, ids: [1, 2], db: { name: "main" }, dry: true });
									throw new Failure("timeout", "slow", "wait");
								},
								{ logger: log },
							),
						),
					),
				);
				const run = parse(lines.at(-1) as string);
				const [span] = spans();
				expect(span?.name).toBe("index rebuild");
				expect(span?.kind).toBe(SpanKind.INTERNAL);
				expect(span?.parentSpanContext).toBeUndefined();
				expect(span?.instrumentationScope.name).toBe(TRACER_NAME);
				const attrs = attrText(span?.attributes ?? {});
				for (const key of ["inherited", "command", "args.flags", "index.size", "ids", "db.name", "dry", "duration_ms", "exit_code", "outcome", "error.type"]) {
					expect([key, attrs[key]]).toEqual([key, String(run[key])]);
				}
				expect(attrs["exception.type"]).toBeUndefined();
				expect(span?.status.code).toBe(SpanStatusCode.ERROR);
				expect(span?.status.message).toBe("slow");
				expect(span?.events.map((e) => e.name)).toEqual(["exception"]);
				expect(run.trace_id).toBe(span?.spanContext().traceId);
			});
		});
	});

	describe("add", () => {
		test("outside a unit it does nothing", () => {
			const { log, lines } = capture();
			add({ k: "v" });
			log.info("x");
			expect(parse(lines[0] as string).k).toBeUndefined();
		});

		test("a nested unit keeps the outer unit's attributes and its additions stay inside it", async () => {
			const { log, lines } = capture();
			await withEnv(NO_TRACE_ENV, () =>
				command(
					"outer",
					[],
					async () => {
						add({ a: 1 });
						await command("inner", [], () => add({ b: 2 }), { logger: log });
						log.info("after");
					},
					{ logger: log },
				),
			);
			const [inner, after, outer] = lines.map(parse);
			expect([inner?.command, inner?.a, inner?.b]).toEqual(["inner", 1, 2]);
			expect([after?.command, after?.a, after?.b]).toEqual(["outer", 1, undefined]);
			expect([outer?.command, outer?.b]).toEqual(["outer", undefined]);
		});
	});

	describe("request", () => {
		test("an ok request carries rpc.method and caller.id on every line and ends in request.handled", async () => {
			const { log, lines } = capture();
			await request(
				"get-plot",
				() => {
					add({ "myapp.code": "not_found" });
					log.info("looking");
				},
				{ logger: log, caller: "sess-1", now: ticks(42) },
			);
			const [inside, run] = lines.map(parse);
			expect(lines).toHaveLength(2);
			expect([inside?.body, inside?.["rpc.method"], inside?.["caller.id"], inside?.trace_id]).toEqual(["looking", "get-plot", "sess-1", undefined]);
			expect(run?.event_name).toBe("request.handled");
			expect(run?.severity_text).toBe("INFO");
			expect([run?.["rpc.method"], run?.["caller.id"], run?.outcome, run?.["myapp.code"], run?.duration_ms]).toEqual(["get-plot", "sess-1", "ok", "not_found", 42]);
			for (const key of ["exit_code", "error.type", "exception.type", "http.request.method"]) expect(run?.[key]).toBeUndefined();
		});

		test("failures: classed, unclassed and cancelled", async () => {
			const { log, lines } = capture();
			await rejection(request("render", () => Promise.reject(new Failure("remote", "renderer said no", "retry")), { logger: log }));
			let run = parse(lines.at(-1) as string);
			expect([run.severity_text, run.outcome, run["error.type"], run["exception.message"], run["caller.id"], run.exit_code]).toEqual([
				"ERROR",
				"error",
				"remote",
				"renderer said no",
				undefined,
				undefined,
			]);
			await rejection(request("render", () => Promise.reject(new Error("boom")), { logger: log }));
			run = parse(lines.at(-1) as string);
			expect([run["error.type"], run["exception.message"]]).toEqual(["internal", "boom"]);
			await rejection(request("stream", () => Promise.reject(new Failure("cancelled", "stream cut by the stop", "rerun")), { logger: log }));
			run = parse(lines.at(-1) as string);
			expect([run.severity_text, run.outcome, run["error.type"], run["exception.type"]]).toEqual(["WARN", "cancelled", "cancelled", undefined]);
		});

		test("continues its traceparent as a server span", async () => {
			await withTracer(async (spans) => {
				const { log, lines } = capture();
				await request("get-plot", () => log.info("inside"), { logger: log, traceparent: PARENT });
				const [span] = spans();
				expect(span?.name).toBe("get-plot");
				expect(span?.kind).toBe(SpanKind.SERVER);
				expect(span?.parentSpanContext?.spanId).toBe(PARENT_SPAN);
				expect(span?.parentSpanContext?.isRemote).toBe(true);
				for (const line of lines.map(parse)) {
					expect(line.trace_id).toBe(PARENT_TRACE);
					expect(line.span_id).toBe(span?.spanContext().spanId);
				}
			});
		});

		test("without a usable traceparent it is a root in its own trace, even inside the server's span", async () => {
			await withTracer(async (spans) => {
				const { log, lines } = capture();
				const tracer = trace.getTracer("t");
				await tracer.startActiveSpan("server", async (server) => {
					for (const traceparent of ["", "garbage", "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331"]) {
						await rejection(
							request(
								"get-plot",
								() => {
									add({ k: 1 });
									throw new Failure("timeout", "slow", "wait");
								},
								{ logger: log, traceparent, caller: "c" },
							),
						);
					}
					server.end();
				});
				const units = spans().filter((s) => s.name === "get-plot");
				const server = spans().find((s) => s.name === "server");
				expect(units).toHaveLength(3);
				for (const span of units) {
					expect(span.parentSpanContext).toBeUndefined();
					expect(span.spanContext().traceId).not.toBe(server?.spanContext().traceId);
					const attrs = attrText(span.attributes);
					expect([attrs["rpc.method"], attrs["caller.id"], attrs.k, attrs.outcome, attrs["error.type"]]).toEqual(["get-plot", "c", "1", "error", "timeout"]);
					expect(span.events.map((e) => e.name)).toEqual(["exception"]);
				}
				expect(parse(lines.at(-1) as string).trace_id).toBe(units[2]?.spanContext().traceId);
			});
		});
	});

	describe("outcomeOf", () => {
		test("maps what was thrown to an outcome and a level", () => {
			expect(outcomeOf(false, undefined)).toEqual(["ok", "info"]);
			expect(outcomeOf(true, new Failure("cancelled", "c", "n"))).toEqual(["cancelled", "warn"]);
			expect(outcomeOf(true, new Failure("terminated", "t", "n"))).toEqual(["cancelled", "warn"]);
			expect(outcomeOf(true, AbortSignal.abort().reason)).toEqual(["cancelled", "warn"]);
			expect(outcomeOf(true, new DOMException("late", "TimeoutError"))).toEqual(["error", "error"]);
			expect(outcomeOf(true, new Error("x"))).toEqual(["error", "error"]);
		});
	});
}
