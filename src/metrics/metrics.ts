// Turns the OTel metric SDK on unless OTEL_SDK_DISABLED=true, sending to the local agent or the
// endpoint the OTEL_EXPORTER_OTLP_* variables name. Apps make instruments with metrics.getMeter(name) from @opentelemetry/api as usual;
// the resource is the identity's, the same as tracing's.
//
//	const shutdown = setupMetrics(id);
//	metrics.getMeter("myapp").createCounter("myapp.items").add(1);
//	await shutdown(2000);
import { diag, metrics } from "@opentelemetry/api";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import type { Identity } from "../identity/identity.ts";
import { DISABLED_VAR, ENDPOINT_VAR, enabled, failFastWhenRefused, installDiagnostics, resourceFor, signalUrl, usesDefault } from "../internal/otel/otel.ts";
import { boundedShutdown, noShutdown, type Shutdown } from "../internal/otel/shutdown.ts";
import type { Logger } from "../logging/logging.ts";

export { DEFAULT_SHUTDOWN_MS, type Shutdown } from "../internal/otel/shutdown.ts";
export { DISABLED_VAR, ENDPOINT_VAR };

/** How often the periodic reader sends the collected metrics, in milliseconds. */
export const EXPORT_INTERVAL_MS = 60_000;

export type MetricsOptions = {
	/** Gets the SDK's errors as WARN lines; default the unit's logger (withLogger), else one made from the identity. */
	logger?: Logger;
};

/** The OTLP exporter to signalUrl; at the default endpoint a refused connection fails at once. */
function exporter(): OTLPMetricExporter {
	const url = signalUrl("metrics");
	const made = new OTLPMetricExporter({ url });
	if (usesDefault("metrics")) failFastWhenRefused(made, url);
	return made;
}

/** The shutdown of the provider the last setup installed. */
let current: Shutdown | undefined;

/**
 * Unless OTEL_SDK_DISABLED is true: installs the global meter provider, a periodic reader
 * every EXPORT_INTERVAL_MS exporting OTLP over HTTP to signalUrl("metrics") (the exporter
 * reads the OTEL_EXPORTER_OTLP_* headers, timeout and compression). A second setup replaces the
 * provider and stops the previous one. Disabled, it installs nothing and creates no timer or
 * handle. It never throws. The returned function collects once more, exports and stops the
 * provider; past its bound it rejects with a timeout Failure, and the export and its retries
 * keep the process alive up to OTEL_EXPORTER_OTLP_TIMEOUT (10 s) unless it calls process.exit;
 * at the default endpoint a refused connection fails at once.
 * The metric SDK reports a failed export only as a WARN line: fulfilment says the provider
 * stopped, not that the numbers arrived.
 */
export function setupMetrics(id: Identity, options: MetricsOptions = {}): Shutdown {
	if (!enabled()) return noShutdown;
	installDiagnostics(id, options.logger);
	try {
		const provider = new MeterProvider({
			resource: resourceFor(id),
			readers: [new PeriodicExportingMetricReader({ exporter: exporter(), exportIntervalMillis: EXPORT_INTERVAL_MS })],
		});
		metrics.disable();
		metrics.setGlobalMeterProvider(provider);
		current?.().catch(() => {});
		const shutdown = boundedShutdown("meter provider", () => provider.shutdown());
		current = shutdown;
		return shutdown;
	} catch (error) {
		diag.error("metrics setup failed; metrics stay off:", error);
		return noShutdown;
	}
}

/** Whether setupMetrics turns the SDK on in this environment. */
export function metricsEnabled(): boolean {
	return enabled();
}
