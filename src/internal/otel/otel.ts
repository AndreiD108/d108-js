// What tracing, metrics and work share: the switch, the endpoint, the resource of an identity,
// the context manager the span travels in, and the SDK's own errors as WARN lines.
import { context, DiagLogLevel, diag, type DiagLogger } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { type ExportResult, ExportResultCode, setGlobalErrorHandler } from "@opentelemetry/core";
import { defaultResource, detectResources, type Resource, resourceAttributesEnvDetector, resourceFromAttributes } from "@opentelemetry/resources";
import type { Identity } from "../../identity/identity.ts";
import { createLogger, currentLogger, type Logger } from "../../logging/logging.ts";
import { safeString } from "../../logging/value.ts";
import { connect, type Socket } from "node:net";

type Env = Readonly<Record<string, string | undefined>>;

/** The OTLP HTTP base URL ("http://collector:4318"); unset or empty, the exporters send to DEFAULT_ENDPOINT. */
export const ENDPOINT_VAR = "OTEL_EXPORTER_OTLP_ENDPOINT";

/** Set to "true" (any case), the trace and metric SDKs stay off. */
export const DISABLED_VAR = "OTEL_SDK_DISABLED";

/** The local agent: OTLP over HTTP on the port registered for it. */
export const DEFAULT_ENDPOINT = "http://127.0.0.1:4318";

function signalVar(signal: string): string {
	return `OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_ENDPOINT`;
}

/**
 * The exporter URL of a signal ("traces", "metrics"): OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT as
 * is, else ENDPOINT_VAR or DEFAULT_ENDPOINT with /v1/<signal> appended.
 */
export function signalUrl(signal: string, env: Env = process.env): string {
	const own = env[signalVar(signal)] ?? "";
	if (own !== "") return own;
	const base = env[ENDPOINT_VAR] ?? "";
	return `${(base === "" ? DEFAULT_ENDPOINT : base).replace(/\/+$/, "")}/v1/${signal}`;
}

/** Whether a signal sends to DEFAULT_ENDPOINT: no endpoint variable names another. */
export function usesDefault(signal: string, env: Env = process.env): boolean {
	return (env[signalVar(signal)] ?? "") === "" && (env[ENDPOINT_VAR] ?? "") === "";
}

export function enabled(env: Env = process.env): boolean {
	return (env[DISABLED_VAR] ?? "").trim().toLowerCase() !== "true";
}

/** How long the refused-connection probe waits before it lets the exporter try. */
export const PROBE_TIMEOUT_MS = 1000;

/** Whether a TCP connect to url's host and port is refused; any other outcome, a timeout included, is false. */
function refused(url: URL): Promise<boolean> {
	return new Promise((resolve) => {
		let socket: Socket;
		try {
			socket = connect({ host: url.hostname, port: Number(url.port || (url.protocol === "https:" ? 443 : 80)) });
		} catch {
			resolve(false);
			return;
		}
		const end = (isRefused: boolean) => {
			socket.destroy();
			resolve(isRefused);
		};
		socket.unref();
		socket.setTimeout(PROBE_TIMEOUT_MS, () => end(false));
		socket.once("connect", () => end(false));
		socket.once("error", (error: NodeJS.ErrnoException) => end(error.code === "ECONNREFUSED"));
	});
}

/**
 * Fails an export at once when nothing listens at url. The exporter retries a refused
 * connection with backoff up to OTEL_EXPORTER_OTLP_TIMEOUT, which holds a short run's exit for
 * seconds on a machine without an agent.
 */
export function failFastWhenRefused<I>(exporter: { export(items: I, done: (result: ExportResult) => void): void }, url: string): void {
	const target = new URL(url);
	const send = exporter.export.bind(exporter);
	exporter.export = (items, done) => {
		const fail = (error: Error) => done({ code: ExportResultCode.FAILED, error });
		void refused(target).then((isRefused) => {
			if (isRefused) {
				const error: NodeJS.ErrnoException = new Error(`connect ECONNREFUSED ${target.host}`);
				error.code = "ECONNREFUSED";
				fail(error);
				return;
			}
			try {
				send(items, done);
			} catch (error) {
				fail(error instanceof Error ? error : new Error(String(error)));
			}
		});
	};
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

// The metric reader keeps only the failed export's text, so the message is checked too.
function isRefused(value: unknown): boolean {
	if (!(value instanceof Error)) return false;
	return (value as NodeJS.ErrnoException).code === "ECONNREFUSED" || value.message.includes("ECONNREFUSED") || isRefused(value.cause);
}

/**
 * Sends the SDK's errors and warnings (a failed export, a bad OTEL_* value) to logger as WARN
 * lines "otel sdk error" instead of the SDK's console print; a refused connection while both
 * signals use DEFAULT_ENDPOINT is a DEBUG line, since a machine without an agent is normal.
 * logger is read when a line is due: the given one, else the unit's (withLogger), else one
 * made from id.
 */
export function installDiagnostics(id: Identity, logger: Logger | undefined): void {
	let fallback: Logger | undefined;
	const quietRefused = usesDefault("traces") && usesDefault("metrics");
	const write = (message: string, args: unknown[]) => {
		let log = logger ?? currentLogger() ?? fallback;
		if (log === undefined) {
			fallback = createLogger(id);
			log = fallback;
		}
		const error = sdkError(message, args);
		if (quietRefused && args.some(isRefused)) log.debug("otel sdk error", { error });
		else log.warn("otel sdk error", { error });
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
