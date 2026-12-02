// Runs an app's function through the real stop sequence inside a test, so a service test sees
// its stop steps, tasks and stop calls behave as they do under run: the signal aborted, the
// tasks drained, the steps in reverse order, the function waited for, process.stop as the last
// line. No signals, no SDKs, no heartbeat, no crash handlers and no process.exit; it may run
// many times in one test file.
//
//	const res = await runInProcess(serve);
//	expect(res.exitCode).toBe(0);
//	checkLines(res.lines);
import { newUlid } from "../identity/ulid.ts";
import { createLogger } from "../logging/logging.ts";
import { writeStart } from "../lifecycle/start.ts";
import { routeConsole } from "../lifecycle/console.ts";
import { type AppFn, DEFAULT_GRACE_MS, type Reason, Sequence } from "../lifecycle/sequence.ts";

/** The service.name of the harness's lines. */
export const HARNESS_NAME = "lifecycletest";

export type HarnessOptions = {
	/** As run's graceMs (default 10 s): a hanging step ends with reason forced. */
	graceMs?: number;
	/** As run's redactFlags, applied to process.argv. */
	redactFlags?: readonly string[];
};

/** What one harness run ended with. */
export type Result = {
	/** The code run would have exited with. */
	exitCode: number;
	/** The reason of process.stop. */
	reason: Reason;
	/** The stop steps that threw or rejected, in run order. */
	failedSteps: string[];
	/** Every line the run wrote, process.start to the last line, each with its newline, as checkLines takes them. */
	lines: string[];
};

/**
 * Runs fn with the state and stop sequence of run and resolves when the sequence ended: fn
 * returned or threw, app.stop was called, or a task threw. The lines go to the result at DEBUG
 * level through a logger with the service.name "lifecycletest", which console also writes to
 * while fn runs. Two harness runs must not overlap: console is one per process.
 */
export async function runInProcess(fn: AppFn, options: HarnessOptions = {}): Promise<Result> {
	const lines: string[] = [];
	const log = createLogger(
		{ name: HARNESS_NAME, version: "dev", instanceId: newUlid(), pid: process.pid, prefix: "" },
		{ writer: (line) => lines.push(line), level: "debug" },
	);
	const restore = routeConsole(log);
	try {
		const seq = new Sequence(log, options.graceMs ?? DEFAULT_GRACE_MS, async () => {});
		writeStart(log, options.redactFlags ?? []);
		seq.start(fn);
		const exitCode = await seq.wait();
		const { reason, failedSteps } = seq.outcome();
		return { exitCode, reason: reason as Reason, failedSteps, lines: [...lines] };
	} finally {
		restore();
	}
}
