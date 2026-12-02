// The request middleware for Hono: one request.handled line and one server span per request.
import { context, SpanKind, trace } from "@opentelemetry/api";
import type { MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { routePath } from "hono/route";
import { ensureContextManager } from "../internal/otel/otel.ts";
import { withAttrSet, withLogger } from "../logging/logging.ts";
import { asError, endSpan, inSpan, loggerOf, type Outcome, TRACER_NAME, type UnitOptions, withRemoteParent } from "./unit.ts";

/** The request header whose value becomes caller.id on every line of the request and on request.handled. */
export const CALLER_ID_HEADER = "Caller-Id";

/**
 * The Hono middleware of contract.md section 4. Per request it continues the trace of the
 * traceparent header (a root span without one), opens a server span named "<method> <route>",
 * puts caller.id from the Caller-Id header on every line, and at the end writes request.handled
 * with http.request.method, http.route (the matched pattern, absent when no route matched),
 * http.response.status_code, duration_ms and outcome: error for a status of 500 or more or an
 * exception (ERROR, with error.type internal and exception.*), cancelled when the client went
 * away first (WARN), ok otherwise (INFO). An HTTPException is a response, not an exception; a
 * thrown value that is not an Error (Hono's onError never sees one) becomes a 500 here.
 * Register it first (`app.use(httpUnit())`). A streamed body is still running when the line is
 * written: the unit ends when the handler returns its response.
 */
export function httpUnit(options: UnitOptions = {}): MiddlewareHandler {
	const now = options.now ?? (() => performance.now());
	return async (c, next) => {
		const log = loggerOf(options);
		const start = now();
		ensureContextManager();
		const parent = withRemoteParent(trace.deleteSpan(context.active()), c.req.header("traceparent"), c.req.header("tracestate"));
		const span = trace.getTracer(TRACER_NAME).startSpan(c.req.method, { kind: SpanKind.SERVER }, parent);
		const ownIndex = c.req.routeIndex;
		await inSpan(parent, span, () =>
			withLogger(log, () =>
				withAttrSet(async (set) => {
					const caller = c.req.header(CALLER_ID_HEADER) ?? "";
					if (caller !== "") set.add({ "caller.id": caller });
					let thrown: unknown;
					let threw = false;
					try {
						await next();
					} catch (caught) {
						threw = true;
						thrown = caught;
					}
					const failure = threw ? asError(thrown) : c.error instanceof HTTPException ? undefined : c.error;
					const status = threw ? 500 : c.res.status;
					const route = c.req.routeIndex === ownIndex ? "" : routePath(c);
					let outcome: Outcome = "ok";
					if (failure !== undefined || status >= 500) outcome = "error";
					else if (c.req.raw.signal.aborted) outcome = "cancelled";
					const attrs: [string, unknown][] = [
						["http.request.method", c.req.method],
						["http.response.status_code", status],
						["duration_ms", Math.floor(now() - start)],
					];
					if (route !== "") attrs.push(["http.route", route]);
					attrs.push(["outcome", outcome]);
					if (failure !== undefined) attrs.push(["error.type", "internal"]);
					const level = outcome === "error" ? "error" : outcome === "cancelled" ? "warn" : "info";
					log.event("request.handled", failure === undefined ? attrs : [...attrs, ["error", failure]], { level });
					span.updateName(route === "" ? c.req.method : `${c.req.method} ${route}`);
					endSpan(span, attrs, failure, failure?.message ?? (status >= 500 ? `status ${status}` : ""));
					if (threw) c.res = new Response("internal server error", { status: 500 });
				}),
			),
		);
	};
}
