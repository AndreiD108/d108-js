// Owns the process (contract.md section 9.1): run sets up logging, tracing and metrics from the
// identity, routes console to the logger, writes process.start, runs the app's function and
// takes every exit through one stop sequence. The causes are the function returning or
// throwing, SIGINT, SIGTERM or SIGHUP, app.stop, and a task that throws. The sequence aborts
// app.signal, waits for the tasks, runs the stop steps in reverse order, waits for the
// function, writes process.stop, flushes spans and metrics and exits with the code of the
// failure table. An uncaught exception or unhandled rejection skips the sequence: process.crash,
// a 2 s flush, exit 1.
//
//	run(createIdentity("api"), async (app) => {
//		const db = await openDb();
//		app.onStop("db", () => db.close());
//		app.task("consumer", (signal) => consume(db, signal));
//		await serve(app);
//	}, { graceMs: 20_000 });
import { writeSync } from "node:fs";
import { exitCode, writeEnvelope } from "../failure/failure.ts";
import type { Identity } from "../identity/identity.ts";
import { checkLogSettings, createLogger, type LoggerOptions } from "../logging/logging.ts";
import { setupMetrics } from "../metrics/metrics.ts";
import { setupTracing } from "../tracing/tracing.ts";
import { writeStart } from "./start.ts";
import { routeConsole } from "./console.ts";
import { catchCrashes } from "./crash.ts";
import { type AppFn, DEFAULT_GRACE_MS, Sequence } from "./sequence.ts";
import { heartbeat, watchSignals } from "./signals.ts";
import { runGuard } from "./state.ts";

export { REDACTED } from "./start.ts";
export { CRASH_FLUSH_MS } from "./crash.ts";
export { type App, type AppFn, DEFAULT_GRACE_MS, FORCED_FLUSH_MS, type Reason, type SignalName } from "./sequence.ts";
export { HEARTBEAT_INTERVAL_MS, SIGNAL_CODES } from "./signals.ts";

export type RunOptions = {
	/** How long the stop sequence may take before the exit is forced (default 10 s). 0 never forces; a second signal still does. */
	graceMs?: number;
	/** Writes process.heartbeat every 60 s (default true). Commands turn it off. */
	heartbeat?: boolean;
	/** Passed to createLogger: keepDays, maxFileBytes and the rest. */
	logging?: LoggerOptions;
	/**
	 * Value-taking long flags, without the dashes, whose values process.start writes as
	 * "redacted": a flag that carries a pepper or a similar value. process.argv keeps the real
	 * value. Such a flag has no short form.
	 */
	redactFlags?: readonly string[];
};

/**
 * Owns the process. It refuses to start on a bad LOG_LEVEL or LOG_OUTPUT (the error envelope on
 * stderr, exit 2), turns tracing and metrics on when the environment asks, makes console write
 * log lines (console.log at INFO), writes process.start, calls fn and ends the process through
 * the stop sequence with process.exit. It returns at once; the process ends only through it. A
 * second call in one process throws a TypeError.
 */
export function run(id: Identity, fn: AppFn, options: RunOptions = {}): void {
	if (runGuard.started) throw new TypeError("run: called twice in one process");
	runGuard.started = true;
	const log = createLogger(id, options.logging);
	const bad = checkLogSettings(id);
	if (bad !== undefined) {
		writeEnvelope({ write: (text: string) => writeSync(2, text) }, bad);
		process.exit(exitCode(bad));
	}
	// The run keeps the process alive until its exit, whatever fn waits on.
	setInterval(() => {}, 1 << 30);

	let shutdowns: ((boundMs: number) => Promise<void>)[] = [];
	const flush = (boundMs: number) => Promise.allSettled(shutdowns.map((shutdown) => shutdown(boundMs)));
	const seq = new Sequence(log, options.graceMs ?? DEFAULT_GRACE_MS, flush);
	const crashed = catchCrashes(seq, id, flush, (code) => process.exit(code));
	shutdowns = [setupTracing(id, { logger: log }), setupMetrics(id, { logger: log })];
	routeConsole(log);

	writeStart(log, options.redactFlags ?? []);
	watchSignals(seq);
	if (options.heartbeat ?? true) heartbeat(seq);
	seq.start(fn);
	seq.wait().then(
		(code) => {
			if (!crashed()) process.exit(code);
		},
		(thrown: unknown) => {
			throw thrown;
		},
	);
}
