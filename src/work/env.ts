// Trace context for child processes: W3C traceparent and tracestate as environment variables.
import { context, trace } from "@opentelemetry/api";
import { w3c } from "./unit.ts";

export const TRACEPARENT_VAR = "TRACEPARENT";
export const TRACESTATE_VAR = "TRACESTATE";

/**
 * TRACEPARENT (and TRACESTATE when the trace has one) of the active span, for a child process:
 * `spawn(cmd, args, { env: { ...process.env, ...childEnv() } })`. Empty when no valid span is
 * active. The child's command continues the trace.
 */
export function childEnv(): Record<string, string> {
	const active = context.active();
	if (trace.getSpanContext(active) === undefined) return {};
	const carrier: Record<string, string> = {};
	w3c.inject(active, carrier, {
		set: (c, key, value) => {
			c[key] = value;
		},
	});
	const env: Record<string, string> = {};
	if (carrier.traceparent !== undefined) env[TRACEPARENT_VAR] = carrier.traceparent;
	if (carrier.tracestate !== undefined && carrier.tracestate !== "") env[TRACESTATE_VAR] = carrier.tracestate;
	return env;
}
