import { diag, metrics, type ProxyTracerProvider, propagation, trace } from "@opentelemetry/api";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { TracerProvider } from "@opentelemetry/sdk-trace";
import { countTimers } from "../../test/handles.ts";
import { withEnv } from "../../test/helpers.ts";
import { capture, GOLDEN } from "../../test/logs.ts";
import { closedEndpoint, countCalls, sendTo } from "../../test/otel.ts";
import type { Suite } from "../../test/suite.ts";
import type { Shutdown } from "../internal/otel/shutdown.ts";
import { setupTracing, tracingEnabled } from "./tracing.ts";

export function cases({ test, expect }: Suite): void {
	test("off with OTEL_SDK_DISABLED=true: no provider, no propagator, no timer", async () => {
		for (const disabled of ["true", "TRUE"]) {
			let shutdown: Shutdown | undefined;
			const timers = countTimers(() => {
				shutdown = withEnv({ OTEL_SDK_DISABLED: disabled }, () => setupTracing(GOLDEN));
			});
			expect(timers).toBe(0);
			expect((trace.getTracerProvider() as ProxyTracerProvider).getDelegate() instanceof TracerProvider).toBe(false);
			expect(metrics.getMeterProvider() instanceof MeterProvider).toBe(false);
			expect(propagation.fields()).toEqual([]);
			await shutdown?.(10);
		}
	});

	test("on with the variable set; a second setup replaces the provider and stops the first", async () => {
		const endpoint = await closedEndpoint();
		const { log } = capture();
		const providers: unknown[] = [];
		let second: Shutdown | undefined;
		try {
			const stops = await countCalls(TracerProvider.prototype, "shutdown", async () => {
				withEnv(sendTo(endpoint), () => {
					setupTracing(GOLDEN, { logger: log });
					providers.push((trace.getTracerProvider() as ProxyTracerProvider).getDelegate());
					second = setupTracing(GOLDEN, { logger: log });
					providers.push((trace.getTracerProvider() as ProxyTracerProvider).getDelegate());
				});
				await Promise.resolve();
			});
			expect(stops).toBe(1);
			expect(providers[0] instanceof TracerProvider && providers[1] instanceof TracerProvider).toBe(true);
			expect(providers[0] === providers[1]).toBe(false);
			expect(propagation.fields()).toEqual(["traceparent", "tracestate", "baggage"]);
		} finally {
			await second?.(1000);
			trace.disable();
			propagation.disable();
			diag.disable();
		}
	});

	test("tracingEnabled is on unless OTEL_SDK_DISABLED is true", () => {
		expect(withEnv({ OTEL_SDK_DISABLED: "true" }, tracingEnabled)).toBe(false);
		expect(withEnv({ OTEL_SDK_DISABLED: undefined, OTEL_EXPORTER_OTLP_ENDPOINT: undefined }, tracingEnabled)).toBe(true);
	});
}
