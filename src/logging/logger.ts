// The logger: builds the line of contract.md section 2 for each call and hands it to one sink.
// No method throws and none returns a promise: a line is written, or counted as lost, before the
// call returns.
import { context, isSpanContextValid, trace } from "@opentelemetry/api";
import type { Identity } from "../identity/identity.ts";
import { type Clock, systemClock, timestamp } from "./clock.ts";
import { currentAttrs } from "./context.ts";
import { FdSink, FileSink, type Sink, WriterSink } from "./files.ts";
import { type Attrs, type Level, Line, type Pair, pairsOf, severity } from "./line.ts";
import { resolveSettings, type Settings, SYSTEM, type System } from "./output.ts";
import { renderText } from "./text.ts";
import { truncate } from "./truncate.ts";
import { wellFormed } from "./value.ts";

/** The ids of the span a line is written in: 32 and 16 lowercase hex digits. */
export type SpanIds = { traceId: string; spanId: string };

export type LoggerOptions = {
	/** How many days of log files stay (default 14); 0 keeps every file. */
	keepDays?: number;
	/** The size cap of a day's file in bytes (default 100 MB); 0 removes the cap. */
	maxFileBytes?: number;
	/** Forces the output over the environment. */
	output?: "stdout" | "file" | "stderr";
	/** The log folder, instead of the one `paths` resolves. */
	dir?: string;
	/** Forces the lowest level written over the environment; for tests. */
	level?: Level;
	/** Gets every JSON line, newline included; nothing else is written. For tests. */
	writer?: (line: string) => void;
	/** The clock, in nanoseconds since the Unix epoch; timestamps, file dates and retention follow it. For tests. */
	now?: () => bigint;
	/** Reads the span a line is written in, instead of the active OTel span; for tests. */
	span?: () => SpanIds | undefined;
};

/** The ids of the active OTel span, when its context is valid. */
function activeSpan(): SpanIds | undefined {
	const span = trace.getSpanContext(context.active());
	if (span === undefined || !isSpanContextValid(span)) return undefined;
	return { traceId: span.traceId, spanId: span.spanId };
}

export type EventOptions = {
	/** Default "info". */
	level?: Level;
	/** Default "". */
	body?: string;
};

/**
 * Writes log lines. Every line also carries the attributes of the unit of work it is written in
 * (withAttrs, withAttrSet); on a repeated key the line's own attribute wins over the unit's,
 * and the unit's over the logger's (`with`).
 */
export type Logger = {
	debug(body: string, attrs?: Attrs): void;
	info(body: string, attrs?: Attrs): void;
	warn(body: string, attrs?: Attrs): void;
	error(body: string, attrs?: Attrs): void;
	/** Writes severity FATAL. It does not end the process. */
	fatal(body: string, attrs?: Attrs): void;
	log(level: Level, body: string, attrs?: Attrs): void;
	/**
	 * Writes an event: a line with event_name (contract.md section 3). This is the one way to set
	 * it; an attribute named event_name is written as attr.event_name.
	 */
	event(name: string, attrs?: Attrs, options?: EventOptions): void;
	/** A logger whose lines all carry attrs. It shares this logger's output. */
	with(attrs: Attrs): Logger;
	/** Whether a line of this level is written. */
	enabled(level: Level): boolean;
	/** What this logger does: the output and what chose it, the level and its source, the folder. */
	readonly settings: Settings;
};

const RANK: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3, fatal: 4 };
const DEFAULT_KEEP_DAYS = 14;
const DEFAULT_MAX_FILE_BYTES = 100 << 20;

type Core = {
	id: Identity;
	settings: Settings;
	clock: Clock;
	span: () => SpanIds | undefined;
	sink: Sink;
	text: boolean;
};

/**
 * Renders one line. surroundings is false for a line the sink writes about itself, which
 * carries no attributes of the unit of work that happens to be running.
 */
function render(core: Core, level: Level, body: string, event: string, layers: readonly (readonly Pair[])[], surroundings: boolean): string {
	const now = core.clock();
	const line = new Line();
	const [number, text] = severity(level);
	line.set("timestamp", timestamp(now));
	line.set("severity_number", number);
	line.set("severity_text", text);
	if (event !== "") {
		line.event = event;
		line.set("event_name", event);
	}
	line.set("body", body);
	line.set("service.name", core.id.name);
	line.set("service.version", core.id.version);
	line.set("service.instance.id", core.id.instanceId);
	line.set("process.pid", core.id.pid);
	if (surroundings) {
		const span = core.span();
		if (span !== undefined) {
			line.set("trace_id", span.traceId);
			line.set("span_id", span.spanId);
		}
	}
	const [fixed, record] = layers;
	if (fixed !== undefined) line.addAll(fixed);
	if (surroundings) line.addAll(currentAttrs());
	if (record !== undefined) line.addAll(record);
	const json = truncate(line);
	return core.text ? renderText(line, now) : json;
}

class ContractLogger implements Logger {
	readonly #core: Core;
	readonly #fixed: readonly Pair[];

	constructor(core: Core, fixed: readonly Pair[]) {
		this.#core = core;
		this.#fixed = fixed;
	}

	get settings(): Settings {
		return { ...this.#core.settings };
	}

	enabled(level: Level): boolean {
		return (RANK[level] ?? RANK.info) >= RANK[this.#core.settings.level];
	}

	with(attrs: Attrs): Logger {
		return new ContractLogger(this.#core, [...this.#fixed, ...pairsOf(attrs)]);
	}

	debug(body: string, attrs?: Attrs): void {
		this.#emit("debug", body, "", attrs);
	}

	info(body: string, attrs?: Attrs): void {
		this.#emit("info", body, "", attrs);
	}

	warn(body: string, attrs?: Attrs): void {
		this.#emit("warn", body, "", attrs);
	}

	error(body: string, attrs?: Attrs): void {
		this.#emit("error", body, "", attrs);
	}

	fatal(body: string, attrs?: Attrs): void {
		this.#emit("fatal", body, "", attrs);
	}

	log(level: Level, body: string, attrs?: Attrs): void {
		this.#emit(level, body, "", attrs);
	}

	event(name: string, attrs?: Attrs, options: EventOptions = {}): void {
		this.#emit(options.level ?? "info", options.body ?? "", name, attrs);
	}

	#emit(level: Level, body: unknown, event: unknown, attrs: unknown): void {
		const core = this.#core;
		try {
			if (!this.enabled(level)) return;
			const name = typeof event === "string" ? event : "";
			const line = render(core, level, wellFormed(typeof body === "string" ? body : String(body)), name, [this.#fixed, pairsOf(attrs)], true);
			core.sink.write(line, { level, event: name });
		} catch {
			// Logging never stops the app. The file sink reports the loss in its next log.dropped.
			if (core.sink instanceof FileSink) core.sink.drop();
		}
	}
}

/**
 * Builds the logger of id. It never throws: when the log file cannot be opened the lines go to
 * stderr as text and the first line says why (log.fallback); a LOG_LEVEL or LOG_OUTPUT outside
 * its set is ignored the same way.
 */
export function buildLogger(id: Identity, options: LoggerOptions = {}, system: System = SYSTEM): Logger {
	const settings = resolveSettings(id, system);
	if (options.output !== undefined) {
		settings.output = options.output;
		settings.outputSource = "output option";
	}
	if (options.dir !== undefined && options.dir !== "") settings.dir = options.dir;
	if (options.level !== undefined) {
		settings.level = options.level;
		settings.levelSource = "level option";
	}
	const core: Core = {
		id,
		settings,
		clock: options.now ?? systemClock,
		span: options.span ?? activeSpan,
		sink: new FdSink(system.stderrFd),
		text: false,
	};
	let fallback: Attrs | undefined;
	if (options.writer !== undefined) {
		core.sink = new WriterSink(options.writer);
		settings.output = "writer";
		settings.outputSource = "writer option";
	} else if (settings.output === "stderr") {
		core.text = true;
	} else if (settings.output === "stdout") {
		core.sink = new FdSink(system.stdoutFd);
	} else {
		try {
			core.sink = new FileSink({
				dir: settings.dir,
				name: id.name,
				maxBytes: options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
				keepDays: options.keepDays ?? DEFAULT_KEEP_DAYS,
				now: core.clock,
				format: (level, event, attrs) => render(core, level, "", event, [[], pairsOf(attrs)], false),
			});
		} catch (thrown) {
			core.text = true;
			const reason = thrown instanceof Error ? thrown.message : String(thrown);
			fallback = { reason: "cannot open the log file; writing to stderr", error: thrown };
			settings.output = "stderr";
			settings.outputSource = `fallback: cannot open the log file: ${reason}`;
		}
	}
	const logger = new ContractLogger(core, []);
	if (fallback !== undefined) logger.event("log.fallback", fallback, { level: "warn" });
	if (settings.error !== undefined) {
		logger.event("log.fallback", { reason: "ignored a bad setting", error: settings.error }, { level: "warn" });
	}
	return logger;
}
