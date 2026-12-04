// An in-memory trace SDK as the global provider, for cases that look at the spans a unit made.
import { createServer, type AddressInfo } from "node:net";
import { type Attributes, trace } from "@opentelemetry/api";
import { InMemorySpanExporter, type ReadableSpan, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { ensureContextManager } from "../src/internal/otel/otel.ts";

/** Runs body with an SDK provider whose ended spans land in the exporter body gets; the global provider is reset afterwards. */
export async function withTracer(body: (spans: () => ReadableSpan[]) => Promise<void>): Promise<void> {
	const exporter = new InMemorySpanExporter();
	const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
	ensureContextManager();
	trace.disable();
	trace.setGlobalTracerProvider(provider);
	try {
		await body(() => exporter.getFinishedSpans());
	} finally {
		trace.disable();
		await provider.shutdown();
	}
}

/** A span's attributes with every value as the text a line would hold for it. */
export function attrText(attributes: Attributes): Record<string, string> {
	return Object.fromEntries(Object.entries(attributes).map(([key, value]) => [key, String(value)]));
}

export const PARENT = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
export const PARENT_TRACE = "0af7651916cd43dd8448eb211c80319c";
export const PARENT_SPAN = "b7ad6b7169203331";

/** An http://127.0.0.1:<port> nothing listens on: a port the system gave and that was closed again. */
export async function closedEndpoint(): Promise<string> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return `http://127.0.0.1:${port}`;
}

/** Calls of prototype[method] while body runs, the method still doing its work. */
export async function countCalls<P extends object>(prototype: P, method: keyof P & string, body: () => Promise<void>): Promise<number> {
	const original = prototype[method] as (...args: unknown[]) => unknown;
	let calls = 0;
	(prototype as Record<string, unknown>)[method] = function (this: unknown, ...args: unknown[]) {
		calls++;
		return original.apply(this, args);
	};
	try {
		await body();
	} finally {
		(prototype as Record<string, unknown>)[method] = original;
	}
	return calls;
}

/** The variables that turn the SDKs on and send to endpoint, over the test runs' OTEL_SDK_DISABLED=true. */
export function sendTo(endpoint: string): Record<string, string> {
	return { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OTEL_SDK_DISABLED: "false" };
}

/** TRACEPARENT and TRACESTATE unset, for a case that must start a root span. */
export const NO_TRACE_ENV: Record<string, string | undefined> = { TRACEPARENT: undefined, TRACESTATE: undefined };
