import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withEnv, withTempDir } from "../../test/helpers.ts";
import { capture, FIXED_NOW, GOLDEN, NO_LOG_ENV, one, parse } from "../../test/logs.ts";
import type { Suite } from "../../test/suite.ts";
import { withAttrs } from "./context.ts";
import { buildLogger, type Logger, type LoggerOptions } from "./logger.ts";
import { type Attrs, checkLogSettings, type Level, runtimeInfo } from "./logging.ts";
import { SYSTEM, type System } from "./output.ts";

/** Builds a logger whose stdout and stderr are files under dir, runs body, and returns what the two files hold. */
function withOutputs(dir: string, options: LoggerOptions, body: (log: Logger) => void): { stdout: string; stderr: string; log: Logger } {
	const paths = { stdout: join(dir, "stdout"), stderr: join(dir, "stderr") };
	const system: System = { ...SYSTEM, stdoutFd: openSync(paths.stdout, "a"), stderrFd: openSync(paths.stderr, "a"), containerMarkers: [] };
	try {
		const log = withEnv({ ...NO_LOG_ENV, TZ: "UTC" }, () => {
			const made = buildLogger(GOLDEN, { now: () => FIXED_NOW, ...options }, system);
			body(made);
			return made;
		});
		return { stdout: readFileSync(paths.stdout, "utf8"), stderr: readFileSync(paths.stderr, "utf8"), log };
	} finally {
		closeSync(system.stdoutFd);
		closeSync(system.stderrFd);
	}
}

export function cases({ describe, test, expect, runtime }: Suite): void {
	describe("logger", () => {
		test("a plain line is the fixed keys in order, then the attributes", () => {
			const { log, lines } = capture();
			log.info("listening", { addr: ":8080" });
			expect(lines).toEqual([
				'{"timestamp":"2026-10-27T14:03:11.482913Z","severity_number":9,"severity_text":"INFO","body":"listening",' +
					'"service.name":"golden","service.version":"1.0.0","service.instance.id":"01JBX7Q2M9K4T8V6W3R5N1P0ZD","process.pid":4242,"addr":":8080"}\n',
			]);
		});

		test("each level has its severity", () => {
			const { log, lines } = capture({ level: "debug" });
			log.debug("d");
			log.info("i");
			log.warn("w");
			log.error("e");
			log.fatal("f");
			log.log("warn", "l");
			expect(lines.map(parse).map((line) => [line.severity_number, line.severity_text, line.body])).toEqual([
				[5, "DEBUG", "d"],
				[9, "INFO", "i"],
				[13, "WARN", "w"],
				[17, "ERROR", "e"],
				[21, "FATAL", "f"],
				[13, "WARN", "l"],
			]);
		});

		test("event sets event_name after severity_text, with its level and body", () => {
			const { log, lines } = capture();
			log.event("job.progress", { job: { name: "reindex" } });
			log.event("job.failed", {}, { level: "error", body: "gave up" });
			expect(lines[0]).toContain('"severity_text":"INFO","event_name":"job.progress","body":"",');
			expect(lines[1]).toContain('"severity_text":"ERROR","event_name":"job.failed","body":"gave up",');
			expect(parse(lines[0] as string)["job.name"]).toBe("reindex");
		});

		test("with adds attributes to every line of the logger it returns", () => {
			const { log, lines } = capture();
			const db = log.with({ svc: "a" }).with({ db: { host: "h" } });
			db.event("db.query", { db: { ms: 3 } });
			log.info("plain");
			const [first, second] = lines.map(parse);
			expect(first?.svc).toBe("a");
			expect(first?.["db.host"]).toBe("h");
			expect(first?.["db.ms"]).toBe(3);
			expect(first?.event_name).toBe("db.query");
			expect(second?.svc).toBeUndefined();
		});

		test("a line carries the ids of its span, after process.pid", () => {
			let span: { traceId: string; spanId: string } | undefined;
			const { log, lines } = capture({ span: () => span });
			log.info("outside");
			span = { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" };
			log.info("inside", { k: 1 });
			expect(parse(lines[0] as string).trace_id).toBeUndefined();
			expect(lines[1]).toContain('"process.pid":4242,"trace_id":"4bf92f3577b34da6a3ce929d0e0e4736","span_id":"00f067aa0ba902b7","k":1}');
		});

		test("the app's level variable wins over LOG_LEVEL; a line below the level is not written", () => {
			const both = capture({}, { LOG_LEVEL: "warn", GOLDEN_LOG_LEVEL: "debug" });
			both.log.debug("d");
			expect(both.lines).toHaveLength(1);
			expect(both.log.settings.levelSource).toBe("GOLDEN_LOG_LEVEL");
			expect(both.log.enabled("debug")).toBe(true);

			const shared = capture({}, { LOG_LEVEL: "WARN" });
			shared.log.info("i");
			shared.log.warn("w");
			expect(shared.lines.map(parse).map((line) => line.body)).toEqual(["w"]);
			expect(shared.log.enabled("info")).toBe(false);
			expect(shared.log.enabled("fatal")).toBe(true);
		});

		test("a bad variable is ignored with one log.fallback line, and checkLogSettings returns the failure", () => {
			const { log, lines } = capture({}, { LOG_LEVEL: "verbose" });
			log.info("still info");
			const [fallback, line] = lines.map(parse);
			expect(lines).toHaveLength(2);
			expect(fallback?.event_name).toBe("log.fallback");
			expect(fallback?.severity_text).toBe("WARN");
			expect(fallback?.reason).toBe("ignored a bad setting");
			expect(fallback?.["exception.message"]).toBe("LOG_LEVEL=verbose is not one of debug, info, warn, error");
			expect(line?.body).toBe("still info");
			expect(log.settings.level).toBe("info");

			const level = withEnv({ ...NO_LOG_ENV, LOG_LEVEL: "verbose" }, () => checkLogSettings(GOLDEN));
			expect(level?.class).toBe("usage");
			expect(level?.message).toContain("LOG_LEVEL=verbose");
			expect(level?.nextStep).toBe("set LOG_LEVEL to debug, info, warn or error, or unset it");
			expect(level?.details).toEqual({ variable: "LOG_LEVEL", value: "verbose" });
			const output = withEnv({ ...NO_LOG_ENV, GOLDEN_LOG_OUTPUT: "syslog", LOG_LEVEL: "verbose" }, () => checkLogSettings(GOLDEN));
			expect(output?.class).toBe("usage");
			expect(output?.message).toBe("GOLDEN_LOG_OUTPUT=syslog is not one of stdout, file, stderr");
			expect(withEnv(NO_LOG_ENV, () => checkLogSettings(GOLDEN))).toBeUndefined();
		});

		test("settings say what the logger does", () => {
			const { log } = capture({ level: "error" });
			expect(log.settings.output).toBe("writer");
			expect(log.settings.outputSource).toBe("writer option");
			expect(log.settings.level).toBe("error");
			expect(log.settings.levelSource).toBe("level option");
			log.settings.level = "debug";
			expect(log.enabled("debug")).toBe(false);
		});

		test("no call throws, whatever it is given", () => {
			const { log, lines } = capture({
				writer: (line) => {
					lines.push(line);
					throw new Error("the writer failed");
				},
			});
			const hostile = {
				toString(): never {
					throw new Error("no string");
				},
			};
			log.info("writer throws");
			log.info(hostile as unknown as string, { k: 1 });
			log.info(undefined as unknown as string, null as unknown as Attrs);
			log.log("loud" as Level, "unknown level");
			log.event(7 as unknown as string, { k: 1 });
			log.with(undefined as unknown as Attrs).info("with nothing");
			expect(lines.map(parse).map((line) => [line.body, line.severity_text, line.event_name])).toEqual([
				["writer throws", "INFO", undefined],
				["undefined", "INFO", undefined],
				["unknown level", "INFO", undefined],
				["", "INFO", undefined],
				["with nothing", "INFO", undefined],
			]);
		});

		test("LOG_OUTPUT=stderr renders text: one line per call, long values and the stack on their own lines", async () => {
			await withTempDir(async (dir) => {
				const error = new Error("boom");
				error.stack = "main.ts:1\nmain.ts:2";
				const { stderr, stdout, log } = withOutputs(dir, { output: "stderr" }, (log) => {
					withAttrs({ "caller.id": "s7" }, () => {
						log.info("listening", { addr: ":8080", note: "has space", n: 3 });
						log.event("job.progress", { job: { name: "reindex" }, detail: "x".repeat(81) }, { level: "warn", body: "slow" });
					});
					log.error("sync failed", { err: error });
					log.info("", { empty: "", eq: "a=b", quote: 'say "hi"', tab: "a\tb" });
				});
				expect(stderr).toBe(
					'14:03:11.482 INFO listening caller.id=s7 addr=:8080 note="has space" n=3\n' +
						"14:03:11.482 WARN job.progress body=slow caller.id=s7 job.name=reindex\n" +
						`    detail=${"x".repeat(81)}\n` +
						"14:03:11.482 ERROR sync failed exception.type=Error exception.message=boom\n" +
						"    exception.stacktrace=main.ts:1\n        main.ts:2\n" +
						'14:03:11.482 INFO  empty="" eq="a=b" quote="say \\"hi\\"" tab="a\\tb"\n',
				);
				expect(stdout).toBe("");
				expect(log.settings.outputSource).toBe("output option");
			});
		});

		test("the text line has the JSON line's limit", async () => {
			await withTempDir(async (dir) => {
				const { stderr } = withOutputs(dir, { output: "stderr" }, (log) => log.info("big", { pad: "p".repeat(100_000) }));
				expect(Buffer.byteLength(stderr)).toBeLessThanOrEqual(64 << 10);
				expect(stderr).toMatch(/^14:03:11\.482 INFO big log\.truncated=true\n {4}pad=p+…\[\d+ bytes cut\]…p+\n$/);
			});
		});

		test("the output stdout writes the JSON line to stdout", async () => {
			await withTempDir(async (dir) => {
				const { stdout, stderr } = withOutputs(dir, { output: "stdout" }, (log) => log.info("to stdout", { k: "v" }));
				expect(one([stdout])).toEqual({ ...parse(stdout), body: "to stdout", k: "v" });
				expect(stdout.endsWith('"k":"v"}\n')).toBe(true);
				expect(stderr).toBe("");
			});
		});

		test("a log file that cannot be opened sends the lines to stderr as text and says so once", async () => {
			await withTempDir(async (dir) => {
				const notADir = join(dir, "not-a-dir");
				writeFileSync(notADir, "x");
				const { stderr, log } = withOutputs(dir, { output: "file", dir: notADir }, (log) => {
					log.info("after", { k: "v" });
					log.info("again");
				});
				const lines = stderr.trimEnd().split("\n");
				expect(lines[0]).toContain('14:03:11.482 WARN log.fallback reason="cannot open the log file; writing to stderr" exception.type=Error');
				expect(stderr).toContain("exception.message=");
				expect(stderr).toContain("not-a-dir");
				expect(stderr.match(/log\.fallback/g)).toHaveLength(1);
				expect(lines.slice(-2)).toEqual(["14:03:11.482 INFO after k=v", "14:03:11.482 INFO again"]);
				expect(log.settings.output).toBe("stderr");
				expect(log.settings.outputSource).toMatch(/^fallback: cannot open the log file: .*not-a-dir/);
			});
		});

		test("the runtime is Bun when Bun runs the process, though Bun sets the Node version too", () => {
			expect(runtimeInfo({ bun: "1.4.5", node: "24.3.0" })).toEqual({ name: "bun", version: "1.4.5" });
			expect(runtimeInfo({ node: "26.14.0" })).toEqual({ name: "node", version: "26.14.0" });
			expect(runtimeInfo().name).toBe(runtime);
			expect(runtimeInfo().version).toBe((runtime === "bun" ? process.versions.bun : process.versions.node) as string);
		});
	});
}
