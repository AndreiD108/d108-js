import { diag, metrics, type ProxyTracerProvider, propagation, trace } from "@opentelemetry/api";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { TracerProvider } from "@opentelemetry/sdk-trace";
import { countTimers } from "../../test/handles.ts";
import { withEnv } from "../../test/helpers.ts";
import { capture, GOLDEN } from "../../test/logs.ts";
import { closedEndpoint, countCalls } from "../../test/otel.ts";
import type { Suite } from "../../test/suite.ts";
import type { Shutdown } from "../internal/otel/shutdown.ts";
import { setupMetrics, metricsEnabled } from "./metrics.ts";

export function cases({ test, expect }: Suite): void {
	test("off without OTEL_EXPORTER_OTLP_ENDPOINT: no provider, no propagator, no timer", async () => {
		for (const endpoint of [undefined, ""]) {
			let shutdown: Shutdown | undefined;
			const timers = countTimers(() => {
				shutdown = withEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: endpoint }, () => setupMetrics(GOLDEN));
			});
			expect(timers).toBe(0);
			expect((trace.getTracerProvider() as ProxyTracerProvider).getDelegate() instanceof TracerProvider).toBe(false);
			expect(metrics.getMeterProvider() instanceof MeterProvider).toBe(false);
			expect(propagation.fields()).toEqual([]);
			await shutdown?.(10);
		}
	});

	test("on with the variable set: a periodic reader; a second setup replaces the provider and stops the first", async () => {
		const endpoint = await closedEndpoint();
		const { log } = capture();
		const providers: unknown[] = [];
		let second: Shutdown | undefined;
		let timers = 0;
		try {
			const stops = await countCalls(MeterProvider.prototype, "shutdown", async () => {
				withEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: endpoint }, () => {
					timers = countTimers(() => setupMetrics(GOLDEN, { logger: log }));
					providers.push(metrics.getMeterProvider());
					second = setupMetrics(GOLDEN, { logger: log });
					providers.push(metrics.getMeterProvider());
				});
				await Promise.resolve();
			});
			expect(timers).toBeGreaterThanOrEqual(1);
			expect(stops).toBe(1);
			expect(providers[0] instanceof MeterProvider && providers[1] instanceof MeterProvider).toBe(true);
			expect(providers[0] === providers[1]).toBe(false);
		} finally {
			await second?.(1000);
			metrics.disable();
			diag.disable();
		}
	});

	test("metricsEnabled follows the variable", () => {
		expect(withEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: "" }, metricsEnabled)).toBe(false);
		expect(withEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" }, metricsEnabled)).toBe(true);
	});
}
