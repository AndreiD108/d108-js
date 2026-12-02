// What tracing, metrics and work share: the switch, the resource of an identity, the context
// manager the span travels in, and the SDK's own errors as WARN lines.
import { context, DiagLogLevel, diag, type DiagLogger } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { setGlobalErrorHandler } from "@opentelemetry/core";
import { defaultResource, detectResources, type Resource, resourceAttributesEnvDetector, resourceFromAttributes } from "@opentelemetry/resources";
import type { Identity } from "../../identity/identity.ts";
import { createLogger, currentLogger, type Logger } from "../../logging/logging.ts";
import { safeString } from "../../logging/value.ts";

/** Turns the trace and metric SDKs on: the agent's OTLP HTTP base URL ("http://127.0.0.1:4318"). Unset or empty, both stay off. */
export const ENDPOINT_VAR = "OTEL_EXPORTER_OTLP_ENDPOINT";

/** The exporter URL of a signal ("traces", "metrics"): the endpoint with /v1/<signal> appended. */
export function signalUrl(signal: string, env: Readonly<Record<string, string | undefined>> = process.env): string {
	return `${(env[ENDPOINT_VAR] ?? "").replace(/\/+$/, "")}/v1/${signal}`;
}

export function enabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
	return (env[ENDPOINT_VAR] ?? "") !== "";
}

/** service.name, service.version, service.instance.id and process.pid over the SDK's defaults (telemetry.sdk.*, OTEL_RESOURCE_ATTRIBUTES). */
export function resourceFor(id: Identity): Resource {
	return defaultResource()
		.merge(detectResources({ detectors: [resourceAttributesEnvDetector] }))
		.merge(
			resourceFromAttributes({
				"service.name": id.name,
				"service.version": id.version,
				"service.instance.id": id.instanceId,
				"process.pid": id.pid,
			}),
		);
}

let contextManagerSet = false;

/**
 * Registers an AsyncLocalStorage context manager as the OTel global unless one is set, so the
 * span a unit of work starts is the active span inside it with or without the SDK. Creates no
 * timer and no handle.
 */
export function ensureContextManager(): void {
	if (contextManagerSet) return;
	contextManagerSet = true;
	const manager = new AsyncLocalStorageContextManager();
	manager.enable();
	if (!context.setGlobalContextManager(manager)) manager.disable();
}

/** One line of the SDK's diagnostics: the message and its arguments, an Error among them kept as the cause. */
function sdkError(message: string, args: unknown[]): Error {
	const text = [message, ...args.map((arg) => (arg instanceof Error ? arg.message : safeString(arg)))].join(" ");
	const cause = args.find((arg) => arg instanceof Error);
	const error = new Error(text, cause === undefined ? undefined : { cause });
	if (cause instanceof Error) error.name = cause.name;
	error.stack = undefined;
	return error;
}

/**
 * Sends the SDK's errors and warnings (a failed export, a bad OTEL_* value) to logger as WARN
 * lines "otel sdk error" instead of the SDK's console print. logger is read when a line is due:
 * the given one, else the unit's (withLogger), else one made from id.
 */
export function installDiagnostics(id: Identity, logger: Logger | undefined): void {
	let fallback: Logger | undefined;
	const write = (message: string, args: unknown[]) => {
		let log = logger ?? currentLogger() ?? fallback;
		if (log === undefined) {
			fallback = createLogger(id);
			log = fallback;
		}
		log.warn("otel sdk error", { error: sdkError(message, args) });
	};
	const sink: DiagLogger = {
		error: (message, ...args) => write(message, args),
		warn: (message, ...args) => write(message, args),
		info: () => {},
		debug: () => {},
		verbose: () => {},
	};
	diag.setLogger(sink, { logLevel: DiagLogLevel.WARN, suppressOverrideMessage: true });
	setGlobalErrorHandler((error) => write("export failed:", [error]));
}
