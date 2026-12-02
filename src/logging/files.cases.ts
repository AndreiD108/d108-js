import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { withEnv, withTempDir } from "../../test/helpers.ts";
import { GOLDEN, NO_LOG_ENV, type Parsed, parse } from "../../test/logs.ts";
import type { Suite } from "../../test/suite.ts";
import { parseInstant } from "./clock.ts";
import { withAttrs } from "./context.ts";
import { type EventFormatter, FdSink, FileSink, type WriteFn } from "./files.ts";
import { createLogger, type Logger, type LoggerOptions } from "./logging.ts";

const NOON = parseInstant("2026-10-27T12:00:00Z");
const SECOND = 1_000_000_000n;
const HOUR = 3600n * SECOND;
const TODAY = "golden.2026-10-27.jsonl";
const TOMORROW = "golden.2026-10-28.jsonl";

type Time = { now: bigint };

/** A logger of GOLDEN that writes dated files in dir and reads time.now as its clock. */
function fileLogger(dir: string, time: Time, options: LoggerOptions = {}): Logger {
	return withEnv(NO_LOG_ENV, () => createLogger(GOLDEN, { output: "file", dir, now: () => time.now, ...options }));
}

function readLines(path: string): Parsed[] {
	return readFileSync(path, "utf8").split("\n").slice(0, -1).map(parse);
}

const size = (path: string) => statSync(path).size;

/** A sink's own event as a short line, so a case can state the whole file. */
const shortEvent: EventFormatter = (_level, event, attrs) => `${JSON.stringify({ event_name: event, ...(attrs as Record<string, unknown>) })}\n`;

function errno(code: string): Error {
	return Object.assign(new Error(code), { code });
}

export function cases({ describe, test, expect }: Suite): void {
	describe("log files", () => {
		test("the file follows the UTC date; files are 0600 and a made folder 0700", async () => {
			await withTempDir(async (dir) => {
				const time = { now: parseInstant("2026-10-27T23:59:59Z") };
				const log = fileLogger(dir, time);
				log.info("before");
				time.now += 2n * SECOND;
				log.info("after");
				expect(readLines(join(dir, TODAY)).map((line) => line.body)).toEqual(["before"]);
				expect(readLines(join(dir, TOMORROW)).map((line) => line.body)).toEqual(["after"]);
				expect(statSync(join(dir, TOMORROW)).mode & 0o777).toBe(0o600);
				const sub = join(dir, "made", "sub");
				fileLogger(sub, time).info("x");
				expect(statSync(sub).mode & 0o777).toBe(0o700);
			});
		});

		test("at the size cap one log.capped is written, then only errors and process.* events, to 10 % over; the next day starts clean", async () => {
			await withTempDir(async (dir) => {
				const time = { now: NOON };
				const log = fileLogger(dir, time, { maxFileBytes: 10_000 });
				const path = join(dir, TODAY);
				for (let i = 0; i < 100; i++) log.info("fill", { i });
				let lines = readLines(path);
				const capped = lines.filter((line) => line.event_name === "log.capped");
				expect(capped).toHaveLength(1);
				expect(capped[0]?.size_bytes as number).toBeGreaterThanOrEqual(10_000);
				expect(capped[0]?.severity_text).toBe("WARN");
				expect(lines.at(-1)?.event_name).toBe("log.capped");

				log.error("still written");
				log.event("process.stop");
				log.info("not written");
				log.event("job.done");
				lines = readLines(path);
				expect(lines.slice(-2).map((line) => line.body || line.event_name)).toEqual(["still written", "process.stop"]);

				for (let i = 0; i < 40; i++) log.error("flood", { pad: "x".repeat(100) });
				const before = size(path);
				expect(before).toBeGreaterThanOrEqual(11_000);
				expect(before).toBeLessThanOrEqual(11_000 + 300);
				log.error("over");
				log.event("process.stop");
				expect(size(path)).toBe(before);
				expect(readLines(path).filter((line) => line.event_name === "log.capped")).toHaveLength(1);

				time.now += 24n * HOUR;
				log.info("new day");
				expect(readLines(join(dir, TOMORROW)).map((line) => line.body)).toEqual(["new day"]);
			});
		});

		test("a cap of 0 is no cap", async () => {
			await withTempDir(async (dir) => {
				const log = fileLogger(dir, { now: NOON }, { maxFileBytes: 0 });
				for (let i = 0; i < 50; i++) log.info("fill", { pad: "x".repeat(1000) });
				expect(readLines(join(dir, TODAY)).map((line) => line.body)).toEqual(new Array(50).fill("fill"));
			});
		});

		test("a file at its limit does not grow when the logger is made again", async () => {
			await withTempDir(async (dir) => {
				const time = { now: NOON };
				const path = join(dir, TODAY);
				let log = fileLogger(dir, time, { maxFileBytes: 10_000 });
				for (let i = 0; i < 200; i++) log.error("flood", { pad: "x".repeat(100) });
				const full = size(path);
				expect(full).toBeGreaterThanOrEqual(11_000);
				expect(full).toBeLessThanOrEqual(11_000 + 300);
				for (let i = 0; i < 5; i++) {
					log = fileLogger(dir, time, { maxFileBytes: 10_000 });
					log.error("after restart");
					log.event("process.start");
				}
				expect(size(path)).toBe(full);
			});
		});

		test("lines lost to failed writes are counted in one log.dropped before the next line", async () => {
			await withTempDir(async (dir) => {
				let failing = false;
				const write: WriteFn = (fd, data, offset, length) => {
					if (failing) throw errno("EIO");
					return writeSync(fd, data, offset, length);
				};
				const sink = new FileSink({ dir, name: "golden", maxBytes: 0, keepDays: 14, now: () => NOON, format: shortEvent, write });
				const meta = { level: "info", event: "" } as const;
				failing = true;
				sink.write("lost 1\n", meta);
				sink.write("lost 2\n", meta);
				sink.write("lost 3\n", meta);
				expect(sink.dropped).toBe(3);
				failing = false;
				sink.write('{"body":"ok"}\n', meta);
				sink.write('{"body":"next"}\n', meta);
				expect(readFileSync(join(dir, TODAY), "utf8")).toBe('{"event_name":"log.dropped","count":3}\n{"body":"ok"}\n{"body":"next"}\n');
				expect(sink.dropped).toBe(0);
			});
		});

		test("a short write gets a newline and counts as a lost line", async () => {
			await withTempDir(async (dir) => {
				let short = false;
				const write: WriteFn = (fd, data, offset, length) => writeSync(fd, data, offset, short && length > 1 ? 11 : length);
				const sink = new FileSink({ dir, name: "golden", maxBytes: 0, keepDays: 0, now: () => NOON, format: shortEvent, write });
				const meta = { level: "info", event: "" } as const;
				sink.write('{"body":"first"}\n', meta);
				short = true;
				sink.write('{"body":"cut here"}\n', meta);
				short = false;
				sink.write('{"body":"third"}\n', meta);
				expect(readFileSync(join(dir, TODAY), "utf8")).toBe('{"body":"first"}\n{"body":"cu\n{"event_name":"log.dropped","count":1}\n{"body":"third"}\n');
			});
		});

		test("a line that fails before its write is counted too", async () => {
			await withTempDir(async (dir) => {
				let broken = false;
				const log = withEnv(NO_LOG_ENV, () =>
					createLogger(GOLDEN, {
						output: "file",
						dir,
						now: () => {
							if (broken) throw new Error("no clock");
							return NOON;
						},
					}),
				);
				log.info("first");
				broken = true;
				log.info("lost");
				broken = false;
				log.info("third");
				const lines = readLines(join(dir, TODAY));
				expect(lines.map((line) => line.body || line.event_name)).toEqual(["first", "log.dropped", "third"]);
				expect([lines[1]?.count, lines[1]?.severity_text, lines[1]?.["service.name"]]).toEqual([1, "WARN", "golden"]);
			});
		});

		test("retention deletes this service's files dated more than keepDays back, and nothing else", async () => {
			await withTempDir(async (dir) => {
				const others = ["golden.notes.txt", "golden.sub.2026-10-01.jsonl", "other.2026-10-01.jsonl"];
				for (const name of ["golden.2026-10-01.jsonl", "golden.2026-10-12.jsonl", "golden.2026-10-13.jsonl", ...others]) writeFileSync(join(dir, name), "{}\n");
				fileLogger(dir, { now: NOON }, { keepDays: 14 });
				expect(readdirSync(dir).sort()).toEqual(["golden.2026-10-13.jsonl", TODAY, ...others]);
			});
		});

		test("keepDays 0 keeps every file", async () => {
			await withTempDir(async (dir) => {
				writeFileSync(join(dir, "golden.2020-01-01.jsonl"), "{}\n");
				fileLogger(dir, { now: NOON }, { keepDays: 0 }).info("x");
				expect(readdirSync(dir).sort()).toEqual(["golden.2020-01-01.jsonl", TODAY]);
			});
		});

		test("retention runs again once 24 hours have passed", async () => {
			await withTempDir(async (dir) => {
				const expired = join(dir, "golden.2026-10-13.jsonl");
				writeFileSync(expired, "{}\n");
				writeFileSync(join(dir, "other.2026-10-01.jsonl"), "{}\n");
				const time = { now: NOON };
				const log = fileLogger(dir, time, { keepDays: 14 });
				log.info("day 1");
				expect(existsSync(expired)).toBe(true);
				time.now += 23n * HOUR;
				log.info("before 24 h");
				expect(existsSync(expired)).toBe(true);
				time.now += 2n * HOUR;
				log.info("day 2");
				expect(existsSync(expired)).toBe(false);
				expect(existsSync(join(dir, "other.2026-10-01.jsonl"))).toBe(true);
			});
		});

		test("a line the sink writes about itself carries no attributes of the unit that runs and no span", async () => {
			await withTempDir(async (dir) => {
				const log = fileLogger(dir, { now: NOON }, { maxFileBytes: 10_000, span: () => ({ traceId: "a".repeat(32), spanId: "b".repeat(16) }) }).with({ fixed: "f" });
				withAttrs({ unit: "u" }, () => {
					for (let i = 0; i < 60; i++) log.info("fill");
				});
				const lines = readLines(join(dir, TODAY));
				const capped = lines.at(-1) as Parsed;
				expect(capped.event_name).toBe("log.capped");
				expect(Object.keys(capped)).toEqual([
					"timestamp",
					"severity_number",
					"severity_text",
					"event_name",
					"body",
					"service.name",
					"service.version",
					"service.instance.id",
					"process.pid",
					"size_bytes",
				]);
				expect([lines[0]?.unit, lines[0]?.fixed, lines[0]?.trace_id]).toEqual(["u", "f", "a".repeat(32)]);
			});
		});
	});

	describe("descriptor sink", () => {
		test("a short write continues where it stopped", () => {
			const fds: number[] = [];
			const parts: Buffer[] = [];
			const sink = new FdSink(7, (fd, data, offset, length) => {
				const n = Math.min(length, 5);
				fds.push(fd);
				parts.push(Buffer.from(data.subarray(offset, offset + n)));
				return n;
			});
			sink.write("héllo wörld\n");
			expect(fds).toEqual([7, 7, 7]);
			expect(Buffer.concat(parts).toString()).toBe("héllo wörld\n");
		});

		test("a full pipe that is not blocking is waited for", () => {
			let calls = 0;
			const written: number[] = [];
			const sink = new FdSink(1, (_fd, _data, _offset, length) => {
				calls++;
				if (calls <= 3) throw errno("EAGAIN");
				written.push(length);
				return length;
			});
			const start = performance.now();
			sink.write("line\n");
			expect(calls).toBe(4);
			expect(written).toEqual([5]);
			expect(performance.now() - start).toBeGreaterThanOrEqual(25);
		});

		test("a pipe that stays full loses the line after about a second, without a throw", () => {
			let calls = 0;
			const sink = new FdSink(1, () => {
				calls++;
				throw errno("EAGAIN");
			});
			const start = performance.now();
			sink.write("line\n");
			expect(calls).toBe(101);
			expect(performance.now() - start).toBeGreaterThanOrEqual(900);
		});

		test("a line given up after a part of it was written does not join the next line", () => {
			const out: Buffer[] = [];
			let room = 0;
			const sink = new FdSink(1, (_fd, data, offset, length) => {
				if (room === 0) throw errno("EPIPE");
				const n = Math.min(length, room);
				room -= n;
				out.push(Buffer.from(data.subarray(offset, offset + n)));
				return n;
			});
			const text = () => Buffer.concat(out).toString();
			room = 6;
			sink.write('{"n":1}\n');
			expect(text()).toBe('{"n":1');
			// Nothing of this line gets out, not even the newline in front of it: the cut stays open.
			sink.write('{"n":2}\n');
			room = 1;
			sink.write('{"n":3}\n');
			expect(text()).toBe('{"n":1\n');
			// The newline went out with the line above, so this one needs none.
			room = 100;
			sink.write('{"n":4}\n');
			sink.write('{"n":5}\n');
			expect(text()).toBe('{"n":1\n{"n":4}\n{"n":5}\n');
		});

		test("a line cut when the pipe stays full does not join the next line either", () => {
			const out: Buffer[] = [];
			let room = 3;
			const sink = new FdSink(1, (_fd, data, offset, length) => {
				if (room === 0) throw errno("EAGAIN");
				const n = Math.min(length, room);
				room -= n;
				out.push(Buffer.from(data.subarray(offset, offset + n)));
				return n;
			});
			sink.write('{"n":1}\n');
			room = 100;
			sink.write('{"n":2}\n');
			sink.write('{"n":3}\n');
			expect(Buffer.concat(out).toString()).toBe('{"n\n{"n":2}\n{"n":3}\n');
		});

		test("any other failure loses the line at once, without a throw", () => {
			let calls = 0;
			const sink = new FdSink(1, () => {
				calls++;
				throw errno("EPIPE");
			});
			sink.write("line\n");
			expect(calls).toBe(1);
		});
	});
}
