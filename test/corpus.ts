// Runs the cases of the contract's corpus (contract/cases.json) through the logging part. The
// unit lane compares each line with the expected object; the integration lane gives the lines
// to logcheck.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import type { Identity } from "../src/identity/identity.ts";
import { parseInstant } from "../src/logging/clock.ts";
import { createLogger, type Level, type Logger, type SpanIds } from "../src/logging/logging.ts";
import { command, httpUnit } from "../src/work/work.ts";
import { rejection, withEnv } from "./helpers.ts";
import { NO_LOG_ENV } from "./logs.ts";

type ErrorSpec = { type: string; message: string; stack?: string | null };

export type Call = {
	level?: Level;
	msg?: string;
	event?: string | null;
	attrs?: [string, unknown][];
	error?: ErrorSpec | null;
	span?: { trace_id: string; span_id: string } | null;
	run?: Record<string, unknown> & { kind: "command" | "request"; error?: ErrorSpec };
};

export type Case = {
	name: string;
	call: Call;
	/** The line as an object; null when nothing is written; "see checks" when `checks` describes it. */
	expected: Record<string, unknown> | null | "see checks";
	checks?: string[];
};

export type Corpus = {
	context: { "service.name": string; "service.version": string; "service.instance.id": string; "process.pid": number; now: string; min_level: string };
	cases: Case[];
};

export function loadCorpus(): Corpus {
	return JSON.parse(readFileSync(fileURLToPath(new URL("../contract/cases.json", import.meta.url)), "utf8")) as Corpus;
}

/** A logger in the corpus's context. `run` makes one case's call and returns what it wrote. */
export function corpusRunner(corpus: Corpus): (call: Call) => Promise<string[]> {
	const { context } = corpus;
	const id: Identity = { name: context["service.name"], version: context["service.version"], instanceId: context["service.instance.id"], pid: context["process.pid"], prefix: "" };
	const now = parseInstant(context.now);
	const lines: string[] = [];
	let span: SpanIds | undefined;
	const log = withEnv({ ...NO_LOG_ENV, LOG_LEVEL: context.min_level }, () => createLogger(id, { writer: (line) => lines.push(line), now: () => now, span: () => span }));
	return async (call) => {
		lines.length = 0;
		span = call.span ? { traceId: call.span.trace_id, spanId: call.span.span_id } : undefined;
		if (call.run !== undefined) await runUnit(log, call.run);
		else write(log, call);
		return [...lines];
	};
}

function write(log: Logger, call: Call): void {
	const attrs: [string, unknown][] = (call.attrs ?? []).map(([key, value]) => [key, corpusValue(value)]);
	if (call.error) attrs.push(["error", errorOf(call.error)]);
	const level = call.level ?? "info";
	if (typeof call.event === "string") log.event(call.event, attrs, { level, body: call.msg ?? "" });
	else log.log(level, call.msg ?? "", attrs);
}

/** The corpus writes a long string as {"repeat": s, "count": n}. */
function corpusValue(value: unknown): unknown {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
	const { repeat, count } = value as { repeat?: unknown; count?: unknown };
	if (typeof repeat === "string" && typeof count === "number" && Object.keys(value).length === 2) return repeat.repeat(count);
	return value;
}

/** An error whose type and message are the corpus's, with no stack unless the corpus gives one. */
function errorOf(spec: ErrorSpec): Error {
	const error = new Error(spec.message);
	error.name = spec.type;
	error.stack = spec.stack ?? undefined;
	return error;
}

/** A clock that reads 0, then ms. */
function lasting(ms: unknown): () => number {
	let calls = 0;
	return () => (calls++ === 0 ? 0 : Number(ms));
}

/** Runs the unit of work the case describes through work: command for command.run, the Hono middleware for request.handled. */
async function runUnit(log: Logger, run: NonNullable<Call["run"]>): Promise<void> {
	const now = lasting(run.duration_ms);
	if (run.kind === "command") {
		const error = run.error === undefined ? undefined : errorOf(run.error);
		const body = () => {
			if (error !== undefined) throw error;
		};
		const done = withEnv({ TRACEPARENT: undefined, TRACESTATE: undefined }, () => command(run.command as string, run.flags as string[], body, { logger: log, now }));
		if (error === undefined) await done;
		else await rejection(done);
		return;
	}
	const app = new Hono();
	app.use(httpUnit({ logger: log, now }));
	app.on(run["http.request.method"] as string, run["http.route"] as string, (c) => c.body(null, run["http.response.status_code"] as 200));
	await app.request(run["http.route"] as string, { method: run["http.request.method"] as string, headers: { "Caller-Id": run["caller.id"] as string } });
}
