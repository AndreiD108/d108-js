// Writes the log line of contract.md sections 2 to 5: output selection from the environment,
// level, the JSON line (or text on stderr), dated files with retention and a size cap, the
// 64 KiB line limit, and attributes carried by the unit of work a line is written in.
//
//	const log = createLogger(createIdentity("myapp"), { keepDays: 14 });
//	log.info("listening", { addr: ":8080" });
//	log.event("job.progress", { job: { name: "reindex", id, items_done: 1200 } });
//	log.error("sync failed", { error });
import type { Failure } from "../failure/failure.ts";
import type { Identity } from "../identity/identity.ts";
import { buildLogger, type Logger, type LoggerOptions } from "./logger.ts";
import { resolveSettings, type Settings } from "./output.ts";

export { AttrSet, currentAttrSet, currentAttrs, currentLogger, withAttrSet, withAttrs, withLogger } from "./context.ts";
export { type Attrs, type Flat, flatten, type Level, MAX_KEY_BYTES } from "./line.ts";
export type { EventOptions, Logger, LoggerOptions, SpanIds } from "./logger.ts";
export type { Output, Settings } from "./output.ts";
export { type RuntimeInfo, runtimeInfo } from "./runtime.ts";
export { MAX_LINE_BYTES, MIN_KEPT_BYTES } from "./truncate.ts";
export type { Scalar } from "./value.ts";

/**
 * Builds the logger of id. It never throws: when the log file cannot be opened the lines go to
 * stderr as text and the first line says why (the event log.fallback); a LOG_LEVEL or
 * LOG_OUTPUT outside its set is ignored the same way. Every call writes its line before it
 * returns.
 */
export function createLogger(id: Identity, options: LoggerOptions = {}): Logger {
	return buildLogger(id, options);
}

/**
 * What the environment asks of a logger of id, before any option: the output and the level,
 * each with what chose it, and the log folder. A logger reports what it does in `settings`.
 */
export function resolveLogSettings(id: Identity): Settings {
	return resolveSettings(id);
}

/**
 * The usage failure for a LOG_LEVEL or LOG_OUTPUT variable of id with a value outside its set,
 * or undefined. A program that must refuse such a start throws it; createLogger only warns.
 */
export function checkLogSettings(id: Identity): Failure | undefined {
	return resolveSettings(id).error;
}
