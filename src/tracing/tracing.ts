// Turns the OTel trace SDK on unless OTEL_SDK_DISABLED=true. Spans go over OTLP HTTP/protobuf
// to the local agent (http://127.0.0.1:4318/v1/traces) or the endpoint the OTEL_EXPORTER_OTLP_*
// variables name; the resource comes from
// the identity, so spans and lines share service.name, service.version and service.instance.id.
//
//	const shutdown = setupTracing(id);
//	await shutdown(2000);
import { diag, propagation, trace } from "@opentelemetry/api";
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import type { Identity } from "../identity/identity.ts";
import type { Logger } from "../logging/logging.ts";
import { DISABLED_VAR, ENDPOINT_VAR, enabled, failFastWhenRefused, ensureContextManager, installDiagnostics, resourceFor, signalUrl, usesDefault } from "../internal/otel/otel.ts";
import { boundedShutdown, noShutdown, type Shutdown } from "../internal/otel/shutdown.ts";

export { DEFAULT_SHUTDOWN_MS, type Shutdown } from "../internal/otel/shutdown.ts";
export { DISABLED_VAR, ENDPOINT_VAR };

export type TracingOptions = {
	/** Gets the SDK's errors as WARN lines; default the unit's logger (withLogger), else one made from the identity. */
	logger?: Logger;
};

/** The OTLP exporter to signalUrl; at the default endpoint a refused connection fails at once. */
function exporter(): OTLPTraceExporter {
	const url = signalUrl("traces");
	const made = new OTLPTraceExporter({ url });
	if (usesDefault("traces")) failFastWhenRefused(made, url);
	return made;
}

/** The shutdown of the provider the last setup installed. */
let current: Shutdown | undefined;

/**
 * Unless OTEL_SDK_DISABLED is true: installs the global tracer provider (a batch processor
 * exporting OTLP over HTTP to signalUrl("traces"); the exporter reads the OTEL_EXPORTER_OTLP_*
 * headers, timeout and compression; a parent-based always-on sampler), the W3C trace-context and
 * baggage propagators and an AsyncLocalStorage context manager. A second setup replaces the
 * provider and stops the previous one. Disabled, it installs nothing and creates no timer or
 * handle. It never throws. The returned function flushes and stops the provider: it rejects
 * with a timeout Failure past its bound and with the SDK's error when the last export failed. A
 * failed export is also a WARN line. Past the bound the stop goes on: the export and its retries
 * keep the process alive up to OTEL_EXPORTER_OTLP_TIMEOUT (10 s), unless it calls process.exit.
 */
export function setupTracing(id: Identity, options: TracingOptions = {}): Shutdown {
	if (!enabled()) return noShutdown;
	installDiagnostics(id, options.logger);
	try {
		ensureContextManager();
		propagation.disable();
		propagation.setGlobalPropagator(new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }));
		const provider = new TracerProvider({
			resource: resourceFor(id),
			spanProcessors: [new BatchSpanProcessor({ exporter: exporter() })],
		});
		trace.disable();
		trace.setGlobalTracerProvider(provider);
		current?.().catch(() => {});
		const shutdown = boundedShutdown("tracer provider", () => provider.shutdown());
		current = shutdown;
		return shutdown;
	} catch (error) {
		diag.error("tracing setup failed; tracing stays off:", error);
		return noShutdown;
	}
}

/** Whether setupTracing turns the SDK on in this environment. */
export function tracingEnabled(): boolean {
	return enabled();
}
