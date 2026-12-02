import { Failure } from "../failure/failure.ts";
import type { App } from "../lifecycle/lifecycle.ts";
import { currentLogger } from "../logging/logging.ts";
import { type Parsed, parse } from "../../test/logs.ts";
import type { Suite } from "../../test/suite.ts";
import { type Result, runInProcess } from "./lifecycletest.ts";

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function aborted(signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) resolve();
		else signal.addEventListener("abort", () => resolve(), { once: true });
	});
}

/** A step that writes one line, so a case reads the order the steps ran in. */
function step(app: App, name: string, error?: unknown): void {
	app.onStop(name, () => {
		app.log.info(`step ${name}`);
		if (error !== undefined) throw error;
	});
}

const events = (lines: Parsed[]) => lines.map((l) => l.event_name).filter((e) => e !== undefined);
const bodies = (lines: Parsed[]) => lines.map((l) => l.body).filter((b) => b !== "");
const last = (lines: Parsed[]) => lines[lines.length - 1] as Parsed;

/** Steps around an http step, a task that ends after the abort, console during the run, app.stop. */
async function runStopOrder(order: string[]): Promise<Result> {
	return runInProcess(async (app) => {
		step(app, "store");
		app.onStop("http", async () => {
			await sleep(10);
			app.log.info("step http");
		});
		app.task("worker", async (signal) => {
			await aborted(signal);
			await sleep(20);
			app.log.info("worker drained");
		});
		console.log("through %s", "console");
		app.stop();
		order.push("fn-wait");
		await aborted(app.signal);
		order.push("fn-returned");
	});
}

async function runFailingSteps(): Promise<Result> {
	return runInProcess(async (app) => {
		step(app, "a");
		step(app, "b", new Error("close failed"));
		app.onStop("c", () => Promise.reject(new TypeError("step boom")));
		throw new Failure("not_found", "no index", "run index rebuild");
	});
}

async function runTaskError(): Promise<Result> {
	return runInProcess(async (app) => {
		step(app, "a");
		app.task("worker", () => {
			throw new Failure("remote", "upstream gone", "retry later");
		});
		await aborted(app.signal);
		throw app.signal.reason;
	});
}

async function runGraceForces(): Promise<Result> {
	return runInProcess(
		(app) => {
			app.onStop("slow", () => new Promise(() => {}));
		},
		{ graceMs: 100 },
	);
}

/** Eight tasks write at once while a step hangs past the grace and writes after the harness returned. */
async function runConcurrent(release: Promise<void>): Promise<Result> {
	return runInProcess(
		async (app) => {
			app.onStop("late", async () => {
				await release;
				app.log.info("after the harness returned");
			});
			for (let i = 0; i < 8; i++) {
				app.task("w", async () => {
					for (let n = 0; n < 50; n++) {
						app.log.info("tick", { worker: i });
						await null;
					}
				});
			}
			app.stop();
			await aborted(app.signal);
		},
		{ graceMs: 100 },
	);
}

async function runLateCauses(): Promise<Result> {
	return runInProcess(async (app) => {
		app.stop();
		await aborted(app.signal);
		await sleep(10);
		app.onStop("late", () => app.log.info("late step ran"));
		app.task("late", () => app.log.info("late task ran"));
		throw new Error("listener broke");
	});
}

/** The harness runs of these cases; the integration lane checks their lines with logcheck. */
export const runs: (() => Promise<Result>)[] = [
	() => runStopOrder([]),
	runFailingSteps,
	runTaskError,
	runGraceForces,
	() => runConcurrent(Promise.resolve()),
	runLateCauses,
];

export function cases({ test, expect }: Suite): void {
	test("tasks drain, then the steps run in reverse order, then fn is waited for", async () => {
		const saved = console.log;
		const order: string[] = [];
		const res = await runStopOrder(order);
		expect(console.log).toBe(saved);
		expect([res.exitCode, res.reason, res.failedSteps]).toEqual([0, "app", []]);
		const lines = res.lines.map(parse);
		expect(events(lines)).toEqual(["process.start", "process.stop"]);
		expect(bodies(lines)).toEqual(["through console", "worker drained", "step http", "step store"]);
		expect(order).toEqual(["fn-wait", "fn-returned"]);
		expect([last(lines).reason, last(lines).exit_code, last(lines).stop_errors, last(lines)["service.name"]]).toEqual([
			"app",
			0,
			0,
			"lifecycletest",
		]);
	});

	test("process.start redacts the named flags in process.argv", async () => {
		const saved = process.argv;
		process.argv = ["node", "app.ts", "--pepper=pp-secret", "--pepper", "pp-2", "--format", "json"];
		try {
			const res = await runInProcess(() => {}, { redactFlags: ["pepper"] });
			const start = parse(res.lines[0] as string);
			expect(start["process.command_args"]).toBe('["node","app.ts","--pepper=redacted","--pepper","redacted","--format","json"]');
			expect([start["process.executable.path"], start["process.runtime.name"]]).toEqual([process.execPath, process.versions.bun === undefined ? "node" : "bun"]);
		} finally {
			process.argv = saved;
		}
	});

	test("every step runs, a failed one is an ERROR line, and a second run starts clean", async () => {
		const res = await runFailingSteps();
		expect([res.exitCode, res.reason, res.failedSteps]).toEqual([5, "error", ["c", "b"]]);
		const lines = res.lines.map(parse);
		expect(bodies(lines)).toEqual(["stop step failed", "step b", "stop step failed", "step a"]);
		const failed = lines.filter((l) => l.body === "stop step failed");
		expect(failed.map((l) => [l.step, l.severity_text, l["exception.type"], l["exception.message"]])).toEqual([
			["c", "ERROR", "TypeError", "step boom"],
			["b", "ERROR", "Error", "close failed"],
		]);
		const stop = last(lines);
		expect([stop.event_name, stop.severity_text, stop.reason, stop["error.type"], stop.exit_code, stop.stop_errors, stop["exception.message"]]).toEqual([
			"process.stop",
			"ERROR",
			"error",
			"not_found",
			5,
			2,
			"no index",
		]);

		const second = await runInProcess((app) => step(app, "only"));
		expect([second.exitCode, second.reason, second.failedSteps]).toEqual([0, "done", []]);
		expect(bodies(second.lines.map(parse))).toEqual(["step only"]);
	});

	test("a task that throws stops the run with its class; fn's cancelled throw after it is quiet", async () => {
		const res = await runTaskError();
		expect([res.exitCode, res.reason]).toEqual([7, "error"]);
		const lines = res.lines.map(parse);
		expect(lines.filter((l) => l.severity_text === "ERROR").map((l) => l.event_name)).toEqual(["process.stop"]);
		const stop = last(lines);
		expect([stop.task, stop["error.type"], stop["exception.message"]]).toEqual(["worker", "remote", "upstream gone"]);
	});

	test("currentLogger is the run's logger in fn and in a step", async () => {
		const seen: unknown[] = [];
		await runInProcess((app) => {
			seen.push(currentLogger() === app.log);
			app.onStop("s", () => seen.push(currentLogger() === app.log));
		});
		expect(seen).toEqual([true, true]);
	});

	test("app.signal aborts with a reason of class cancelled", async () => {
		let reason: unknown;
		const res = await runInProcess((app) => {
			app.stop();
			reason = app.signal.reason;
		});
		expect((reason as Error).name).toBe("AbortError");
		expect([res.exitCode, res.reason]).toEqual([0, "app"]);
	});

	test("fn throwing nothing or a non-Error is an internal error", async () => {
		for (const thrown of [undefined, 42]) {
			const res = await runInProcess(() => {
				throw thrown;
			});
			expect([res.exitCode, res.reason, last(res.lines.map(parse))["error.type"]]).toEqual([1, "error", "internal"]);
		}
	});

	test("the grace forces a hanging step", async () => {
		const res = await runGraceForces();
		expect([res.exitCode, res.reason]).toEqual([0, "forced"]);
		const stop = last(res.lines.map(parse));
		expect([stop.reason, stop.phase, stop.step, stop.severity_text]).toEqual(["forced", "steps", "slow", "WARN"]);
	});

	test("lines are whole, and stay as returned when an abandoned step writes later", async () => {
		let release = () => {};
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		const res = await runConcurrent(released);
		const n = res.lines.length;
		expect(res.lines.map(parse).filter((l) => l.body === "tick")).toHaveLength(400);
		expect(res.reason).toBe("forced");
		release();
		await sleep(20);
		expect(res.lines).toHaveLength(n);
	});

	test("a cause after the stop is an ERROR line; a step or task added after the steps began does not run", async () => {
		const res = await runLateCauses();
		expect([res.exitCode, res.reason]).toEqual([0, "app"]);
		const lines = res.lines.map(parse);
		expect(bodies(lines)).not.toContain("late step ran");
		expect(bodies(lines)).not.toContain("late task ran");
		const warned = lines.filter((l) => l.severity_text === "WARN").map((l) => [l.step, l.task]);
		expect(warned).toEqual([
			["late", undefined],
			[undefined, "late"],
		]);
		const late = lines.find((l) => l.body === "error after the stop started");
		expect([late?.severity_text, late?.["exception.message"]]).toEqual(["ERROR", "listener broke"]);
	});
}
