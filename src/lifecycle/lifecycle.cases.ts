import { capture, GOLDEN, type Parsed, parse } from "../../test/logs.ts";
import type { Suite } from "../../test/suite.ts";
import type { Logger } from "../logging/logger.ts";
import { routeConsole } from "./console.ts";
import { writeCrash } from "./crash.ts";
import { run } from "./lifecycle.ts";
import { DEFAULT_GRACE_MS, FORCED_FLUSH_MS, Sequence } from "./sequence.ts";
import { heartbeat } from "./signals.ts";
import { commandArgs, REDACTED } from "./start.ts";
import { runGuard } from "./state.ts";

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

const never = () => new Promise<never>(() => {});
const last = (lines: string[]) => parse(lines[lines.length - 1] as string);

/** A sequence over a captured logger whose flush records its bound and, when hang is set, never ends. */
function sequence(graceMs: number, hang = false): { seq: Sequence; lines: string[]; bounds: number[] } {
	const { log, lines } = capture();
	const bounds: number[] = [];
	const seq = new Sequence(log, graceMs, (bound) => {
		bounds.push(bound);
		return hang ? never() : Promise.resolve();
	});
	return { seq, lines, bounds };
}

export function cases({ describe, test, expect }: Suite): void {
	test("commandArgs redacts the named flags' values and nothing else", () => {
		const R = REDACTED;
		const table: [string, string[], string[]][] = [
			["separate value", ["app", "set", "--pepper", "pp-x"], ["app", "set", "--pepper", R]],
			["joined value", ["app", "--pepper=pp-x"], ["app", `--pepper=${R}`]],
			["empty joined value", ["app", "--pepper="], ["app", `--pepper=${R}`]],
			["repeated", ["app", "--pepper", "a", "--pepper=b"], ["app", "--pepper", R, `--pepper=${R}`]],
			["two names", ["app", "--token", "t", "--pepper", "p"], ["app", "--token", R, "--pepper", R]],
			["value starting with a dash", ["app", "--pepper", "-x", "--format", "json"], ["app", "--pepper", R, "--format", "json"]],
			["value equal to a named flag", ["app", "--pepper", "--token", "next"], ["app", "--pepper", R, "next"]],
			["after the terminator", ["app", "--", "--pepper", "p"], ["app", "--", "--pepper", R]],
			["trailing flag without value", ["app", "--pepper"], ["app", "--pepper"]],
			["other flags and prefixes", ["app", "--peppers", "x", "--pepper-file=f", "-p", "y"], ["app", "--peppers", "x", "--pepper-file=f", "-p", "y"]],
			["runtime named like a flag", ["--pepper", "x"], ["--pepper", "x"]],
		];
		for (const [name, input, want] of table) {
			const before = [...input];
			expect([name, commandArgs(input, ["pepper", "token"])]).toEqual([name, want]);
			expect([name, input]).toEqual([name, before]);
		}
		expect(commandArgs(["app", "--pepper", "x"], [])).toEqual(["app", "--pepper", "x"]);
	});

	describe("forcing", () => {
		test("a forcing signal sets the code; the line keeps the first signal", async () => {
			const { seq, lines, bounds } = sequence(0);
			seq.onStop("slow", never);
			seq.start(() => {});
			seq.stop({ reason: "signal", code: 143, signal: "SIGTERM" });
			setTimeout(() => seq.force(130), 20);
			expect(await seq.wait()).toBe(130);
			const stop = last(lines);
			expect([stop.reason, stop.signal, stop.exit_code, stop.step, stop.phase]).toEqual(["forced", "SIGTERM", 130, "slow", "steps"]);
			expect(bounds).toEqual([FORCED_FLUSH_MS]);
		});

		test("after a forcing signal, the next one cuts the flush", async () => {
			const { seq } = sequence(0, true);
			seq.onStop("slow", never);
			seq.start(() => {});
			seq.stop({ reason: "signal", code: 130, signal: "SIGINT" });
			setTimeout(() => seq.force(130), 10);
			setTimeout(() => seq.force(129), 40);
			expect(await seq.wait()).toBe(129);
		});

		test("after the grace forced, a signal cuts the flush and sets the code; the line keeps the sequence's", async () => {
			const { seq, lines } = sequence(30, true);
			seq.onStop("slow", never);
			seq.start(() => {});
			setTimeout(() => seq.force(130), 80);
			const started = performance.now();
			expect(await seq.wait()).toBe(130);
			expect(performance.now() - started).toBeLessThanOrEqual(1000);
			const stop = last(lines);
			expect([stop.reason, stop.step, stop.exit_code]).toEqual(["forced", "slow", 0]);
		});

		test("a forced line counts the steps that failed before it", async () => {
			const { seq, lines } = sequence(50);
			seq.onStop("slow", never);
			seq.onStop("b", () => {
				throw new Error("close failed");
			});
			seq.start(() => {});
			await seq.wait();
			expect([last(lines).reason, last(lines).stop_errors, last(lines).step]).toEqual(["forced", 1, "slow"]);
		});
	});

	test("the flush gets what is left of the grace, at least 2 s; the default grace when it is 0", async () => {
		const short = sequence(100);
		short.seq.start(() => {});
		await short.seq.wait();
		expect(short.bounds[0]).toBe(FORCED_FLUSH_MS);

		const long = sequence(8000);
		long.seq.start(() => {});
		await long.seq.wait();
		expect(long.bounds[0]).toBeGreaterThan(7000);
		expect(long.bounds[0]).toBeLessThanOrEqual(8000);

		const none = sequence(0);
		none.seq.start(() => {});
		await none.seq.wait();
		expect(none.bounds[0]).toBeGreaterThan(DEFAULT_GRACE_MS - 1000);
	});

	test("heartbeat writes every interval until the stop starts", async () => {
		const { seq, lines } = sequence(0);
		heartbeat(seq, 10);
		await sleep(55);
		seq.stop({ reason: "app", code: 0 });
		const n = lines.filter((l) => parse(l).event_name === "process.heartbeat").length;
		await sleep(30);
		expect(n).toBeGreaterThanOrEqual(2);
		expect(n).toBeLessThanOrEqual(6);
		expect(lines.filter((l) => parse(l).event_name === "process.heartbeat")).toHaveLength(n);
	});

	describe("crash", () => {
		test("process.crash is FATAL with exit_code 1, the failed steps and exception.*; no later step, no process.stop", async () => {
			const { seq, lines } = sequence(0);
			seq.onStop("c", () => {
				seq.log.info("step c ran");
			});
			seq.onStop("b", () => {
				throw new Error("close failed");
			});
			seq.onStop("a", () => {
				seq.crash(new RangeError("half done"));
			});
			seq.start(() => {});
			await seq.wait();
			const crash = lines.map(parse).find((l) => l.event_name === "process.crash") ?? {};
			expect([crash.event_name, crash.severity_text, crash.exit_code, crash.stop_errors, crash["exception.type"], crash["exception.message"]]).toEqual([
				"process.crash",
				"FATAL",
				1,
				0,
				"RangeError",
				"half done",
			]);
			expect(lines.map((l) => parse(l).event_name).filter((e) => e !== undefined)).toEqual(["process.crash"]);
			expect(lines.map((l) => parse(l).body).filter((b) => b !== "")).toEqual([]);
		});

		test("when the logger throws, a reduced line goes to stderr", () => {
			const throwing = new Proxy({} as Logger, {
				get: () => () => {
					throw new Error("sink gone");
				},
			});
			const seq = new Sequence(throwing, 0, () => Promise.resolve());
			const out: string[] = [];
			writeCrash(seq, GOLDEN, "not an error", (text) => out.push(text));
			expect(out).toHaveLength(1);
			const line = parse(out[0] as string) as Parsed;
			expect([line.event_name, line.severity_text, line.exit_code, line["service.name"], line["exception.message"]]).toEqual([
				"process.crash",
				"FATAL",
				1,
				"golden",
				"thrown: not an error",
			]);
			expect(out[0]?.endsWith("}\n")).toBe(true);
		});
	});

	test("a second run in one process throws", () => {
		const before = runGuard.started;
		runGuard.started = true;
		try {
			expect(() => run(GOLDEN, () => {})).toThrow(/called twice/);
		} finally {
			runGuard.started = before;
		}
	});

	test("console writes lines at its levels, an Error as exception.*, until restored", () => {
		const { log, lines } = capture({ level: "debug" });
		const saved = console.log;
		const restore = routeConsole(log);
		try {
			console.debug("d");
			console.log("n=%d", 3);
			console.info("i", { a: 1 });
			console.warn("w");
			console.error("failed:", new TypeError("bad"), "after");
		} finally {
			restore();
		}
		expect(console.log).toBe(saved);
		const got = lines.map(parse).map((l) => [l.severity_text, l.body, l["exception.type"]]);
		expect(got).toEqual([
			["DEBUG", "d", undefined],
			["INFO", "n=3", undefined],
			["INFO", "i { a: 1 }", undefined],
			["WARN", "w", undefined],
			["ERROR", "failed: after", "TypeError"],
		]);
	});
}
