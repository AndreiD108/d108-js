import { context, TraceFlags, trace } from "@opentelemetry/api";
import { TraceState } from "@opentelemetry/core";
import { ensureContextManager } from "../internal/otel/otel.ts";
import type { Suite } from "../../test/suite.ts";
import { childEnv } from "./env.ts";

export function cases({ test, expect }: Suite): void {
	test("childEnv is empty without an active span", () => {
		expect(childEnv()).toEqual({});
	});

	test("childEnv carries the active span as TRACEPARENT and its trace state as TRACESTATE", () => {
		ensureContextManager();
		const parent = trace.wrapSpanContext({
			traceId: "0102030405060708090a0b0c0d0e0f10",
			spanId: "0102030405060708",
			traceFlags: TraceFlags.SAMPLED,
			traceState: new TraceState("vendor=x"),
		});
		const env = context.with(trace.setSpan(context.active(), parent), () => childEnv());
		expect(env).toEqual({ TRACEPARENT: "00-0102030405060708090a0b0c0d0e0f10-0102030405060708-01", TRACESTATE: "vendor=x" });
		const plain = trace.wrapSpanContext({ traceId: "0102030405060708090a0b0c0d0e0f10", spanId: "0102030405060708", traceFlags: TraceFlags.NONE });
		expect(context.with(trace.setSpan(context.active(), plain), () => childEnv())).toEqual({
			TRACEPARENT: "00-0102030405060708090a0b0c0d0e0f10-0102030405060708-00",
		});
	});
}
