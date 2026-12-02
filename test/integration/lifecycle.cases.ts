// run in a child process per scenario, on this lane's runtime (one scenario also as a compiled
// Bun binary): exit codes, the lines in the log file, every run's lines through logcheck. The
// in-process harness's runs go through logcheck too.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkLines, findLogcheck } from "../../src/contracttest/contracttest.ts";
import { runs } from "../../src/lifecycletest/lifecycletest.cases.ts";
import { testEnv } from "../../src/paths/paths.ts";
import { compileWithBun, onPath, silentServer } from "../children.ts";
import { withTempDir } from "../helpers.ts";
import { NO_LOG_ENV, type Parsed, parse } from "../logs.ts";
import type { Suite } from "../suite.ts";

const CHILD = fileURLToPath(new URL("./lifecycle-child.ts", import.meta.url));
const PREFIX = "LIFECYCLE_TEST";
/** A child still running after this is killed, so a hung run fails its case instead of outliving the lane. */
const CHILD_DEADLINE_MS = 25_000;

type Exit = { code: number | null; lines: Parsed[]; raw: string[]; stderr: string; ms: number };

/** The lines of every log file under dir. */
function readLines(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const file of readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort()) {
		for (const line of readFileSync(join(dir, file), "utf8").split("\n")) if (line !== "") out.push(`${line}\n`);
	}
	return out;
}

/** Runs the scenario in cmd with its folders under a temp dir, LOG_OUTPUT=file, plus vars; reads the log file back. */
function runScenario(cmd: string[], scenario: string, vars: Record<string, string> = {}, args: string[] = []): Promise<Exit> {
	return withDir(async (dir) => {
		const env: Record<string, string | undefined> = { ...process.env };
		for (const name of Object.keys(env)) {
			if (name.endsWith("LOG_LEVEL") || name.endsWith("LOG_OUTPUT") || name.startsWith("OTEL_") || name.startsWith("D108_LIFECYCLE_")) delete env[name];
		}
		for (const name of [...Object.keys(NO_LOG_ENV), "TRACEPARENT", "TRACESTATE"]) delete env[name];
		const started = performance.now();
		const { code, stderr } = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
			const child = spawn(cmd[0] as string, [...cmd.slice(1), ...args], {
				env: { ...env, ...testEnv(PREFIX, dir), LOG_OUTPUT: "file", D108_LIFECYCLE_SCENARIO: scenario, ...vars },
				stdio: ["ignore", "ignore", "pipe"],
			});
			const err: Buffer[] = [];
			child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
			const deadline = setTimeout(() => child.kill("SIGKILL"), CHILD_DEADLINE_MS);
			child.on("error", reject);
			child.on("close", (exit) => {
				clearTimeout(deadline);
				resolve({ code: exit, stderr: Buffer.concat(err).toString() });
			});
		});
		const ms = performance.now() - started;
		const raw = readLines(vars[`${PREFIX}_LOGS_DIR`] ?? join(dir, "logs"));
		if (raw.length > 0) checkLines(raw);
		return { code, lines: raw.map(parse), raw, stderr, ms };
	});
}

async function withDir<T>(body: (dir: string) => Promise<T>): Promise<T> {
	let out: T | undefined;
	await withTempDir(async (dir) => {
		out = await body(dir);
	});
	return out as T;
}

const events = (lines: Parsed[]) => lines.map((l) => l.event_name).filter((e) => e !== undefined);
const steps = (lines: Parsed[]) => lines.filter((l) => l.body === "step ran").map((l) => l.step);
const last = (lines: Parsed[]) => lines[lines.length - 1] ?? {};
const pick = (line: Parsed, keys: string[]) => Object.fromEntries(keys.map((k) => [k, line[k]]));

export function cases({ describe, test, expect }: Suite): void {
	const noLogcheck = findLogcheck() === undefined;
	const here = [process.execPath, CHILD];
	const scenario = (name: string, body: () => Promise<void>, timeoutMs = 30_000) =>
		test.skipIf(noLogcheck)(`${name} [missing: logcheck on PATH]`, body, timeoutMs);

	describe("run in a child process", () => {
		scenario("process.start redacts the named flags; process.argv keeps them", async () => {
			const r = await runScenario(here, "redact", {}, ["--pepper", "pp-secret", "--format=json"]);
			expect([r.code, r.stderr]).toEqual([0, ""]);
			const args = String(r.lines[0]?.["process.command_args"]);
			expect(args).not.toContain("pp-secret");
			expect(args.endsWith('"--pepper","redacted","--format=json"]')).toBe(true);
		});

		scenario("a clean end runs the steps in reverse order", async () => {
			const r = await runScenario(here, "clean");
			expect([r.code, r.stderr]).toEqual([0, ""]);
			expect(events(r.lines)).toEqual(["process.start", "process.stop"]);
			expect(steps(r.lines)).toEqual(["c", "b", "a"]);
			const start = r.lines[0] as Parsed;
			expect([start["process.runtime.name"], start["process.executable.path"]]).toEqual([process.versions.bun === undefined ? "node" : "bun", process.execPath]);
			expect(pick(last(r.lines), ["reason", "exit_code", "stop_errors", "severity_text"])).toEqual({ reason: "done", exit_code: 0, stop_errors: 0, severity_text: "INFO" });
		});

		for (const [signal, code] of [
			["SIGTERM", 143],
			["SIGINT", 130],
			["SIGHUP", 129],
		] as const) {
			scenario(`${signal} exits ${code}; the cancelled throw from fn is quiet`, async () => {
				const r = await runScenario(here, "signal", { D108_LIFECYCLE_SIGNAL: signal });
				expect(r.code).toBe(code);
				expect(pick(last(r.lines), ["event_name", "reason", "signal", "exit_code"])).toEqual({ event_name: "process.stop", reason: "signal", signal, exit_code: code });
				expect(steps(r.lines)).toEqual(["a"]);
				expect(r.lines.filter((l) => l.severity_text === "ERROR")).toHaveLength(0);
			});
		}

		scenario("app.stop from a task: the steps run after the tasks ended", async () => {
			const r = await runScenario(here, "stop");
			expect(r.code).toBe(0);
			expect(pick(last(r.lines), ["reason", "exit_code"])).toEqual({ reason: "app", exit_code: 0 });
			expect(r.lines.map((l) => l.body).filter((b) => b === "worker done" || b === "step ran")).toEqual(["worker done", "step ran"]);
		});

		scenario("failing steps are ERROR lines; fn's class sets the code", async () => {
			const r = await runScenario(here, "failstep");
			expect(r.code).toBe(5);
			expect(steps(r.lines)).toEqual(["b", "a"]);
			const failed = r.lines.filter((l) => l.body === "stop step failed");
			expect(failed.map((l) => [l.step, l.severity_text, l["exception.type"]])).toEqual([
				["c", "ERROR", "TypeError"],
				["b", "ERROR", "Error"],
			]);
			expect(pick(last(r.lines), ["reason", "stop_errors", "exit_code", "error.type", "exception.message", "severity_text"])).toEqual({
				reason: "error",
				stop_errors: 2,
				exit_code: 5,
				"error.type": "not_found",
				"exception.message": "no index",
				severity_text: "ERROR",
			});
		});

		scenario("a throw from fn is reason error, exit 1, after the steps", async () => {
			const r = await runScenario(here, "fnerror");
			expect(r.code).toBe(1);
			expect(steps(r.lines)).toEqual(["a"]);
			expect(pick(last(r.lines), ["event_name", "reason", "error.type", "exception.message"])).toEqual({
				event_name: "process.stop",
				reason: "error",
				"error.type": "internal",
				"exception.message": "fn boom",
			});
		});

		scenario("a hanging step is forced at the grace", async () => {
			const r = await runScenario(here, "hang");
			expect(r.code).toBe(0);
			expect(r.ms).toBeLessThanOrEqual(3000);
			expect(pick(last(r.lines), ["event_name", "reason", "step", "phase", "severity_text"])).toEqual({
				event_name: "process.stop",
				reason: "forced",
				step: "slow",
				phase: "steps",
				severity_text: "WARN",
			});
			expect(steps(r.lines)).toEqual([]);
		});

		scenario("a task's error stops the run with its class", async () => {
			const r = await runScenario(here, "taskerror");
			expect(r.code).toBe(7);
			expect(pick(last(r.lines), ["reason", "task", "error.type", "exception.message"])).toEqual({
				reason: "error",
				task: "worker",
				"error.type": "remote",
				"exception.message": "upstream gone",
			});
		});

		scenario("a second SIGINT forces at once", async () => {
			const r = await runScenario(here, "doublesigint");
			expect(r.code).toBe(130);
			expect(r.ms).toBeLessThanOrEqual(3000);
			expect(pick(last(r.lines), ["reason", "signal", "step"])).toEqual({ reason: "forced", signal: "SIGINT", step: "slow" });
		});

		scenario("the forcing SIGINT sets the code over the first SIGTERM", async () => {
			const r = await runScenario(here, "termthenint");
			expect(r.code).toBe(130);
			expect(pick(last(r.lines), ["reason", "signal", "exit_code"])).toEqual({ reason: "forced", signal: "SIGTERM", exit_code: 130 });
		});

		scenario("process.stop is written past the size cap", async () => {
			const r = await runScenario(here, "cap");
			expect(r.code).toBe(0);
			expect(events(r.lines)).toContain("log.capped");
			expect(last(r.lines).event_name).toBe("process.stop");
		});

		scenario("an error after the stop is an ERROR line and keeps the code", async () => {
			const r = await runScenario(here, "lateerror");
			expect(r.code).toBe(0);
			const late = r.lines.find((l) => l.body === "error after the stop started");
			expect([late?.severity_text, late?.["exception.message"]]).toEqual(["ERROR", "listener broke"]);
			expect(last(r.lines).reason).toBe("app");
		});

		scenario("a task or step added after the steps began does not run", async () => {
			const task = await runScenario(here, "latetask");
			expect(task.code).toBe(0);
			expect(task.lines.map((l) => l.body)).not.toContain("late ran");
			expect(task.lines.filter((l) => l.severity_text === "WARN").map((l) => l.task)).toEqual(["late"]);
			const step = await runScenario(here, "lateonstop");
			expect(steps(step.lines)).toEqual([]);
			expect(step.lines.filter((l) => l.severity_text === "WARN").map((l) => l.step)).toEqual(["late"]);
		});

		scenario("a forced line counts the failed steps", async () => {
			const r = await runScenario(here, "hangafterfail");
			expect(pick(last(r.lines), ["reason", "stop_errors", "step"])).toEqual({ reason: "forced", stop_errors: 1, step: "slow" });
		});

		scenario("the flush is bounded by 2 s when the grace remainder is below it", async () => {
			const silent = await silentServer();
			try {
				const r = await runScenario(here, "flush", { OTEL_EXPORTER_OTLP_ENDPOINT: silent.endpoint });
				expect([r.code, r.stderr]).toEqual([0, ""]);
				expect(r.ms).toBeGreaterThanOrEqual(1500);
				expect(r.ms).toBeLessThanOrEqual(6000);
				expect(last(r.lines).event_name).toBe("process.stop");
			} finally {
				await silent.close();
			}
		});

		scenario("a signal cuts the flush after the grace forced; its code is the exit code", async () => {
			const silent = await silentServer();
			try {
				const r = await runScenario(here, "forcedflush", { OTEL_EXPORTER_OTLP_ENDPOINT: silent.endpoint });
				expect(r.code).toBe(130);
				expect(r.ms).toBeLessThanOrEqual(2500);
				expect(pick(last(r.lines), ["reason", "step", "exit_code"])).toEqual({ reason: "forced", step: "slow", exit_code: 0 });
			} finally {
				await silent.close();
			}
		});

		scenario("a bad LOG_LEVEL refuses to start: the usage envelope, exit 2, no process.start", async () => {
			const r = await runScenario(here, "clean", { LOG_LEVEL: "loud" });
			expect(r.code).toBe(2);
			expect((JSON.parse(r.stderr) as Parsed).class).toBe("usage");
			expect(events(r.lines)).not.toContain("process.start");
		});

		scenario("console writes the run's lines", async () => {
			const r = await runScenario(here, "console");
			expect([r.code, r.stderr]).toEqual([0, ""]);
			expect(r.lines.map((l) => [l.severity_text, l.body, l["exception.type"], l["service.name"]]).slice(1, 3)).toEqual([
				["INFO", "through console { k: 'v' }", undefined, "lifecycle-test"],
				["ERROR", "failed:", "TypeError", "lifecycle-test"],
			]);
		});
	});

	describe("the crash path", () => {
		for (const [name, type, message] of [
			["uncaught", "RangeError", "half done"],
			["rejection", "Error", "nobody waits"],
		] as const) {
			scenario(`${name}: process.crash, no stop step, exit 1`, async () => {
				const r = await runScenario(here, name);
				expect(r.code).toBe(1);
				expect(r.ms).toBeLessThanOrEqual(3000);
				expect(events(r.lines)).toEqual(["process.start", "process.crash"]);
				expect(pick(last(r.lines), ["severity_text", "exit_code", "stop_errors", "exception.type", "exception.message"])).toEqual({
					severity_text: "FATAL",
					exit_code: 1,
					stop_errors: 0,
					"exception.type": type,
					"exception.message": message,
				});
				expect(String(last(r.lines)["exception.stacktrace"])).toContain("lifecycle-child.ts");
				expect(steps(r.lines)).toEqual([]);
			});
		}

		scenario("a crash during the stop sequence ends it: no later step, no process.stop, while the flush waits", async () => {
			const silent = await silentServer();
			try {
				const r = await runScenario(here, "crashinstop", { OTEL_EXPORTER_OTLP_ENDPOINT: silent.endpoint });
				expect(r.code).toBe(1);
				expect(r.ms).toBeGreaterThanOrEqual(1500);
				expect(events(r.lines)).toEqual(["process.start", "command.run", "process.crash"]);
				expect(last(r.lines)["exception.message"]).toBe("during the stop");
				expect(steps(r.lines)).toEqual([]);
			} finally {
				await silent.close();
			}
		});

		scenario("the crash flush is bounded by 2 s", async () => {
			const silent = await silentServer();
			try {
				const r = await runScenario(here, "crashflush", { OTEL_EXPORTER_OTLP_ENDPOINT: silent.endpoint });
				expect(r.code).toBe(1);
				expect(r.ms).toBeGreaterThanOrEqual(1500);
				expect(r.ms).toBeLessThanOrEqual(5000);
				expect(last(r.lines).event_name).toBe("process.crash");
			} finally {
				await silent.close();
			}
		});

		scenario("with the log folder unwritable, process.crash goes to stderr and the exit is 1", async () => {
			await withTempDir(async (dir) => {
				const locked = join(dir, "locked");
				mkdirSync(locked, { mode: 0o500 });
				chmodSync(locked, 0o500);
				try {
					const r = await runScenario(here, "uncaught", { [`${PREFIX}_LOGS_DIR`]: join(locked, "logs") });
					expect(r.code).toBe(1);
					expect(r.raw).toHaveLength(0);
					expect(r.stderr).toContain("log.fallback");
					expect(r.stderr).toContain("process.crash");
					expect(r.stderr).toContain("half done");
				} finally {
					chmodSync(locked, 0o700);
				}
			});
		});

		test.skipIf(noLogcheck || onPath("bun") === undefined)(
			"a compiled binary's crash names the .ts lines [missing: logcheck or bun on PATH]",
			async () => {
				await withTempDir(async (dir) => {
					const binary = compileWithBun(CHILD, join(dir, "lifecycle-child"), ["--sourcemap=linked"]);
					rmSync(`${binary}.map`, { force: true });
					const r = await runScenario([binary], "uncaught");
					expect(r.code).toBe(1);
					expect(last(r.lines).event_name).toBe("process.crash");
					expect(String(last(r.lines)["exception.stacktrace"])).toMatch(/lifecycle-child\.ts:\d+:\d+/);
				});
			},
			60_000,
		);
	});

	test.skipIf(noLogcheck)("the in-process harness's lines pass logcheck [missing: logcheck on PATH]", async () => {
		for (const harnessRun of runs) checkLines((await harnessRun()).lines);
	});
}
