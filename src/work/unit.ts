// The command and request units of work of contract.md section 4: a span, the attributes
// gathered while the unit runs, one wide event at the end.
import { type Context, context, type Span, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { classOf, exitCode } from "../failure/failure.ts";
import { ensureContextManager } from "../internal/otel/otel.ts";
import { safeString } from "../logging/value.ts";
import { type Attrs, currentAttrSet, currentAttrs, currentLogger, flatten, type Level, type Logger, withAttrSet, withAttrs, withLogger } from "../logging/logging.ts";

export const TRACER_NAME = "@andreid108/d108/work";

export type Outcome = "ok" | "error" | "cancelled";

export type UnitOptions = {
	/** Writes the unit's lines; default the logger of withLogger around the call. */
	logger?: Logger;
	/** The clock duration_ms is measured on, in milliseconds; for tests. */
	now?: () => number;
};

export type RequestOptions = UnitOptions & {
	/** The W3C traceparent the request carried; empty or malformed, the request is a root span. */
	traceparent?: string;
	/** The W3C tracestate that came with traceparent. */
	tracestate?: string;
	/** Becomes caller.id on every line of the request and on request.handled. */
	caller?: string;
};

/** The W3C propagator, used directly so a trace continues without setupTracing. */
export const w3c = new W3CTraceContextPropagator();

/** Puts attrs on the current unit of work: every later line inside it and its final event carry them. Outside a unit it does nothing. */
export function add(attrs: Attrs): void {
	currentAttrSet()?.add(attrs);
}

export function loggerOf(options: UnitOptions): Logger {
	const logger = options.logger ?? currentLogger();
	if (logger === undefined) throw new TypeError("work: no logger; pass options.logger or call inside withLogger");
	return logger;
}

/** ctx with parent as its span context, from a traceparent header and its tracestate; ctx itself when traceparent is missing or bad. */
export function withRemoteParent(ctx: Context, traceparent: string | undefined, tracestate: string | undefined): Context {
	const header = traceparent?.trim() ?? "";
	if (header === "") return ctx;
	const carrier: Record<string, string> = { traceparent: header };
	const state = tracestate?.trim() ?? "";
	if (state !== "") carrier.tracestate = state;
	return w3c.extract(ctx, carrier, {
		get: (c, key) => c[key],
		keys: (c) => Object.keys(c),
	});
}

/** nothing thrown is ok at INFO; a cancelled or terminated class is cancelled at WARN; anything else is error at ERROR. */
export function outcomeOf(threw: boolean, thrown: unknown): [Outcome, Level] {
	if (!threw) return ["ok", "info"];
	const cls = classOf(thrown);
	if (cls === "cancelled" || cls === "terminated") return ["cancelled", "warn"];
	return ["error", "error"];
}

/** An Error for anything thrown, so the line gets exception.*. */
export function asError(thrown: unknown): Error {
	return thrown instanceof Error ? thrown : new Error(`thrown: ${safeString(thrown)}`);
}

/** The span attributes of the event's attributes, through flatten so they equal the line; exception.* is left to the span's exception event. */
function spanAttributes(attrs: Attrs): Record<string, string | number | boolean> {
	const out: Record<string, string | number | boolean> = {};
	for (const { key, value } of flatten(attrs)) {
		if (key.startsWith("exception.")) continue;
		if (typeof value === "bigint") out[key] = Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
		else out[key] = value;
	}
	return out;
}

/** Puts the unit's attributes and attrs on span, records error when given, and ends it. */
export function endSpan(span: Span, attrs: readonly (readonly [string, unknown])[], error: Error | undefined, description: string): void {
	span.setAttributes(spanAttributes([...currentAttrs(), ...attrs]));
	if (error !== undefined) span.recordException(error);
	if (description !== "") span.setStatus({ code: SpanStatusCode.ERROR, message: description });
	span.end();
}

/** Runs body in parent with span as the active span. */
export function inSpan<T>(parent: Context, span: Span, body: () => T): T {
	ensureContextManager();
	return context.with(trace.setSpan(parent, span), body);
}

/**
 * Runs body inside the unit's span and attribute set, then writes event with the attributes of
 * ending (given whether body threw and what) followed by outcome, error.type and exception.*.
 */
async function runUnit<T>(
	log: Logger,
	now: () => number,
	span: Span,
	event: string,
	ending: (threw: boolean, thrown: unknown) => [string, unknown][],
	body: () => T | Promise<T>,
): Promise<T> {
	const start = now();
	let threw = false;
	let original: unknown;
	let result: T | undefined;
	try {
		result = await body();
	} catch (caught) {
		threw = true;
		original = caught;
	}
	const thrown = original ?? (threw ? new Error(`thrown: ${safeString(original)}`) : undefined);
	const [outcome, level] = outcomeOf(threw, thrown);
	const attrs: [string, unknown][] = [["duration_ms", Math.floor(now() - start)], ...ending(threw, thrown), ["outcome", outcome]];
	if (threw) attrs.push(["error.type", classOf(thrown)]);
	const error = outcome === "error" ? asError(thrown) : undefined;
	log.event(event, error === undefined ? attrs : [...attrs, ["error", error]], { level });
	endSpan(span, attrs, error, error?.message ?? "");
	if (threw) throw original;
	return result as T;
}

function clockOf(options: UnitOptions): () => number {
	return options.now ?? (() => performance.now());
}

/**
 * Runs body as one CLI command run. name is the subcommand path ("index rebuild"), flags the
 * flag names given (args.flags). The span continues the active span, else TRACEPARENT and
 * TRACESTATE from the environment, else it is a root. Inside body every line carries command,
 * args.flags and what add puts on the unit, and currentLogger returns the unit's logger. At the
 * end one command.run line: duration_ms, exit_code, outcome, and error.type with exception.*
 * when body threw. What body returns is returned; what it throws is thrown again.
 */
export function command<T>(name: string, flags: readonly string[], body: () => T | Promise<T>, options: UnitOptions = {}): Promise<T> {
	const log = loggerOf(options);
	ensureContextManager();
	let parent = context.active();
	if (!trace.getSpanContext(parent)) parent = withRemoteParent(parent, process.env.TRACEPARENT, process.env.TRACESTATE);
	const span = trace.getTracer(TRACER_NAME).startSpan(name, { kind: SpanKind.INTERNAL }, parent);
	const ending = (threw: boolean, thrown: unknown): [string, unknown][] => [["exit_code", threw ? exitCode(thrown) : 0]];
	return inSpan(parent, span, () =>
		withLogger(log, () =>
			withAttrs({ command: name, "args.flags": flags.join(" ") }, () => withAttrSet(() => runUnit(log, clockOf(options), span, "command.run", ending, body))),
		),
	);
}

/**
 * Runs body as one request of a socket or RPC server. method is the operation ("get-plot"): it
 * names the span and is rpc.method on every line. The span continues options.traceparent;
 * without one, or with one that does not parse, it is a root whatever span is active (the
 * server's own). At the end one request.handled line: rpc.method, duration_ms, outcome, and
 * error.type with exception.* when body threw. A refusal the app answers with its own code is
 * a normal return with the code added through add.
 */
export function request<T>(method: string, body: () => T | Promise<T>, options: RequestOptions = {}): Promise<T> {
	const log = loggerOf(options);
	ensureContextManager();
	const parent = withRemoteParent(trace.deleteSpan(context.active()), options.traceparent, options.tracestate);
	const span = trace.getTracer(TRACER_NAME).startSpan(method, { kind: SpanKind.SERVER }, parent);
	return inSpan(parent, span, () =>
		withLogger(log, () =>
			withAttrs({ "rpc.method": method }, () =>
				withAttrSet((set) => {
					if (options.caller !== undefined && options.caller !== "") set.add({ "caller.id": options.caller });
					return runUnit(log, clockOf(options), span, "request.handled", () => [], body);
				}),
			),
		),
	);
}
