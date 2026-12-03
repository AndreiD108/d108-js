// The request middleware for Hono: one request.handled line and one server span per request.
import { context, SpanKind, trace } from "@opentelemetry/api";
import type { MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { routePath } from "hono/route";
import { envelope, Failure, httpStatus, toFailure } from "../failure/failure.ts";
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
 * away first (WARN), ok otherwise (INFO). An HTTPException, and an error the app's onError
 * answered below 500, is a response, not an exception; a thrown value that is not an Error
 * (Hono's onError never sees one) becomes a 500 with the error envelope here.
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
					const status = threw ? 500 : c.res.status;
					const failure = threw ? asError(thrown) : c.error instanceof HTTPException || status < 500 ? undefined : c.error;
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
					if (threw) c.res = errorResponse(thrown);
				}),
			),
		);
	};
}

/**
 * The error answer of the house API: the status httpStatus gives the thrown value and its error
 * envelope as JSON. A Failure keeps its details; anything else goes out as the internal envelope
 * without details, so no internal message reaches the client. status replaces the class's status.
 */
export function errorResponse(thrown: unknown, status?: number): Response {
	const failure = toFailure(thrown ?? new Error(String(thrown)));
	const shown = failure !== thrown && failure.cause === thrown ? new Failure(failure.class, failure.message, failure.nextStep) : failure;
	return new Response(envelope(shown), { status: status ?? httpStatus(failure), headers: { "Content-Type": "application/json" } });
}
