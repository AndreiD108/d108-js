// What the logging cases share: the corpus's identity and clock, a logger that keeps its lines,
// and the environment a logger must not inherit from the shell that runs the tests.
import type { Identity } from "../src/identity/identity.ts";
import { parseInstant } from "../src/logging/clock.ts";
import { createLogger, type Logger, type LoggerOptions } from "../src/logging/logging.ts";
import { withEnv } from "./helpers.ts";

export const GOLDEN: Identity = { name: "golden", version: "1.0.0", instanceId: "01JBX7Q2M9K4T8V6W3R5N1P0ZD", pid: 4242, prefix: "" };

export const FIXED_NOW = parseInstant("2026-10-27T14:03:11.482913Z");

/** Every variable a logger of GOLDEN reads, unset. Spread it into withEnv, then set the ones under test. */
export const NO_LOG_ENV: Record<string, string | undefined> = {
	LOG_LEVEL: undefined,
	GOLDEN_LOG_LEVEL: undefined,
	LOG_OUTPUT: undefined,
	GOLDEN_LOG_OUTPUT: undefined,
	GOLDEN_LOGS_DIR: undefined,
	GOLDEN_STATE_DIR: undefined,
	JOURNAL_STREAM: undefined,
};

/** A logger of GOLDEN at the fixed clock whose JSON lines land in `lines`. env is what the environment holds while it is built. */
export function capture(options: LoggerOptions = {}, env: Record<string, string | undefined> = {}): { log: Logger; lines: string[] } {
	const lines: string[] = [];
	const log = withEnv({ ...NO_LOG_ENV, ...env }, () => createLogger(GOLDEN, { writer: (line) => lines.push(line), now: () => FIXED_NOW, ...options }));
	return { log, lines };
}

export type Parsed = Record<string, unknown>;

export function parse(line: string): Parsed {
	return JSON.parse(line) as Parsed;
}

/** The only line written; throws when there is not exactly one. */
export function one(lines: readonly string[]): Parsed {
	if (lines.length !== 1) throw new Error(`want one line, got ${lines.length}: ${lines.join("").slice(0, 400)}`);
	return parse(lines[0] as string);
}

/** The parts of a value cut by the line limit: `<head>…[<removed> bytes cut]…<tail>`. Throws when value was not cut. */
export function cutParts(value: unknown): { head: string; tail: string; removed: number } {
	const match = /^(.*?)…\[(\d+) bytes cut\]…(.*)$/s.exec(typeof value === "string" ? value : "");
	if (match === null) throw new Error(`no sentinel in ${JSON.stringify(value)?.slice(0, 80)}`);
	return { head: match[1] as string, tail: match[3] as string, removed: Number(match[2]) };
}
