// The state of one run and its stop sequence (contract.md section 9.1), shared by run (the
// process owner) and runInProcess (the in-process harness). run adds the signals, the
// heartbeat, the crash path, the SDKs and the exit; the harness adds none of them.
import { classOf, exitCode } from "../failure/failure.ts";
import type { Level } from "../logging/line.ts";
import type { Logger } from "../logging/logger.ts";
import { withLogger } from "../logging/context.ts";
import { safeString } from "../logging/value.ts";
import { asError } from "../work/unit.ts";

/** The reason of process.stop. */
export type Reason = "done" | "error" | "signal" | "app" | "forced";

/** The signals that start the stop sequence. */
export type SignalName = "SIGINT" | "SIGTERM" | "SIGHUP";

/** How long the stop sequence may take before the exit is forced. */
export const DEFAULT_GRACE_MS = 10_000;

/** The bound of the flush after a forced process.stop, and the floor of any other. */
export const FORCED_FLUSH_MS = 2_000;

/** What the app's function gets: the run's signal and logger, and the calls that shape its end. */
export type App = {
	/** Aborted when the stop sequence starts. Its reason is an AbortError, of class cancelled. */
	readonly signal: AbortSignal;
	/** The run's logger. */
	readonly log: Logger;
	/**
	 * Registers a named stop step. The steps run in reverse order of registration once the tasks
	 * ended, every one of them; a step that throws or rejects is an ERROR line with its name. A
	 * step registered once the steps began does not run, and a WARN line says so.
	 */
	onStop(name: string, step: () => unknown): void;
	/** Starts the stop sequence with reason app and exit code 0. Later calls do nothing. */
	stop(): void;
	/**
	 * Starts fn as a named background task the stop sequence waits for. A throw or rejection
	 * starts the stop with reason error and its class's exit code (after the stop started, a
	 * cancelled or terminated one is quiet); a normal end is quiet. Once the steps began, fn does
	 * not start and a WARN line says so.
	 */
	task(name: string, fn: (signal: AbortSignal) => unknown): void;
};

/** The app's function. It returns, or rejects, when the app is done or when app.signal aborts. */
export type AppFn = (app: App) => unknown;

/** What started the stop sequence. error is set for reason error only. */
export type Cause = {
	reason: Exclude<Reason, "forced">;
	code: number;
	error?: unknown;
	signal?: SignalName;
	task?: string;
};

type Phase = "tasks" | "steps" | "fn";

type Deferred = { promise: Promise<void>; resolve: () => void };

function deferred(): Deferred {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

/** The cause of a throw from fn or a task; throwing nothing counts as an internal error. */
export function errorCause(thrown: unknown, task?: string): Cause {
	const error = thrown ?? new Error(`thrown: ${safeString(thrown)}`);
	const code = exitCode(error);
	return { reason: "error", code: code === 0 ? 1 : code, error, ...(task === undefined ? {} : { task }) };
}

function quiet(error: unknown): boolean {
	const cls = classOf(error);
	return cls === "cancelled" || cls === "terminated";
}

/** One run: its causes, tasks, steps, the sequence and the last line. */
export class Sequence {
	readonly log: Logger;
	readonly #controller = new AbortController();
	readonly #graceMs: number;
	readonly #flush: (boundMs: number) => Promise<unknown>;
	readonly #steps: { name: string; step: () => unknown }[] = [];
	readonly #tasks = new Set<Promise<void>>();
	#closed = false;
	#phase: Phase = "tasks";
	#current = "";
	readonly #failed: string[] = [];
	#cause: Cause | undefined;
	readonly #stopping = deferred();
	readonly #forced = deferred();
	readonly #forced2 = deferred();
	#forces = 0;
	#forceCode = 0;
	#lastCode = 0;
	#fnRun: Promise<void> = Promise.resolve();
	#reason: Reason | "" = "";
	#crashed = false;

	/** flush stops the SDKs within its bound; the harness passes one that does nothing. */
	constructor(log: Logger, graceMs: number, flush: (boundMs: number) => Promise<unknown>) {
		this.log = log;
		this.#graceMs = graceMs;
		this.#flush = flush;
	}

	get signal(): AbortSignal {
		return this.#controller.signal;
	}

	/** Whether the first cause arrived. */
	get stopping(): boolean {
		return this.#cause !== undefined;
	}

	/** The handle the app's function gets. */
	app(): App {
		return {
			signal: this.signal,
			log: this.log,
			onStop: (name, step) => this.onStop(name, step),
			stop: () => this.stop({ reason: "app", code: 0 }),
			task: (name, fn) => this.task(name, fn),
		};
	}

	onStop(name: string, step: () => unknown): void {
		if (this.#closed || this.#crashed) {
			this.log.warn("stop step registered after the steps began; it does not run", { step: name });
			return;
		}
		this.#steps.push({ name, step });
	}

	task(name: string, fn: (signal: AbortSignal) => unknown): void {
		if (this.#closed || this.#crashed) {
			this.log.warn("task started after the steps began; it does not run", { task: name });
			return;
		}
		const running: Promise<void> = Promise.resolve().then(async () => {
			try {
				await fn(this.signal);
			} catch (thrown) {
				this.stop(errorCause(thrown, name));
			} finally {
				this.#tasks.delete(running);
			}
		});
		this.#tasks.add(running);
	}

	/**
	 * Records the first cause, aborts the signal and starts the sequence. A later cause joins: an
	 * error outside the cancelled classes is an ERROR line and changes nothing.
	 */
	stop(cause: Cause): void {
		if (this.#cause === undefined) {
			this.#cause = cause;
			this.#stopping.resolve();
			this.#controller.abort();
			return;
		}
		if (cause.error === undefined || quiet(cause.error)) return;
		this.log.error("error after the stop started", [["error", asError(cause.error)], ...(cause.task === undefined ? [] : [["task", cause.task] as const])]);
	}

	/** Ends the sequence at once with code as the exit code. A second force cuts the flush. */
	force(code: number): void {
		this.#forces++;
		this.#lastCode = code;
		if (this.#forces === 1) {
			this.#forceCode = code;
			this.#forced.resolve();
		} else if (this.#forces === 2) {
			this.#forced2.resolve();
		}
	}

	/** Runs fn with the run's logger as currentLogger; its end, or its throw, is a cause. */
	start(fn: AppFn): void {
		this.#fnRun = withLogger(this.log, async () => {
			try {
				await fn(this.app());
				this.stop({ reason: "done", code: 0 });
			} catch (thrown) {
				this.stop(errorCause(thrown));
			}
		});
	}

	/**
	 * Waits for the first cause, runs the sequence under the grace, writes process.stop, flushes
	 * and returns the exit code. The grace or a force abandons the sequence where it is. The
	 * flush bound is 2 s when forced, else what is left of the grace with a 2 s floor (the
	 * default grace when the grace is 0). A force during the flush (the second, if one already
	 * forced) cuts it, and its code is returned; the line keeps the code the sequence had.
	 */
	async wait(): Promise<number> {
		await this.#stopping.promise;
		const begin = performance.now();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<boolean>((resolve) => {
			if (this.#graceMs > 0) timer = setTimeout(() => resolve(true), this.#graceMs);
		});
		const forced = await Promise.race([this.#sequence().then(() => false), deadline, this.#forced.promise.then(() => true)]);
		clearTimeout(timer);
		const cause = this.#cause as Cause;
		const cut = this.#forces > 0 ? this.#forced2.promise : this.#forced.promise;
		const code = forced && this.#forceCode !== 0 ? this.#forceCode : cause.code;
		this.#lastLine(cause, code, forced);
		const grace = this.#graceMs > 0 ? this.#graceMs : DEFAULT_GRACE_MS;
		const bound = forced ? FORCED_FLUSH_MS : Math.max(grace - (performance.now() - begin), FORCED_FLUSH_MS);
		const cutCode = await Promise.race([
			this.#flush(bound).then(
				() => undefined,
				() => undefined,
			),
			cut.then(() => this.#lastCode),
		]);
		return cutCode ?? code;
	}

	/**
	 * Writes process.crash for an uncaught exception or unhandled rejection: FATAL, exit_code 1,
	 * the failed steps so far, exception.*. No later stop step starts, and a process.stop not yet
	 * written is not written.
	 */
	crash(thrown: unknown): void {
		this.#crashed = true;
		this.log.event(
			"process.crash",
			[
				["exit_code", 1],
				["stop_errors", this.#failed.length],
				["error", asError(thrown)],
			],
			{ level: "fatal" },
		);
	}

	/** The reason of the last line ("" when there is none) and the failed steps, in run order. */
	outcome(): { reason: Reason | ""; failedSteps: string[] } {
		return { reason: this.#reason, failedSteps: [...this.#failed] };
	}

	async #sequence(): Promise<void> {
		this.#setPhase("tasks", "");
		while (this.#tasks.size > 0) await Promise.all([...this.#tasks]);
		this.#closed = true;
		for (const { name, step } of [...this.#steps].reverse()) {
			if (this.#crashed) return;
			this.#setPhase("steps", name);
			try {
				await withLogger(this.log, step);
			} catch (thrown) {
				this.#failed.push(name);
				this.log.error("stop step failed", { step: name, error: asError(thrown) });
			}
		}
		this.#setPhase("fn", "");
		await this.#fnRun;
	}

	#setPhase(phase: Phase, step: string): void {
		this.#phase = phase;
		this.#current = step;
	}

	/** process.stop; a forced one keeps the cause's error and names the phase and step it cut. */
	#lastLine(cause: Cause, code: number, forced: boolean): void {
		if (this.#crashed) return;
		const reason: Reason = forced ? "forced" : cause.reason;
		const attrs: [string, unknown][] = [
			["exit_code", code],
			["stop_errors", this.#failed.length],
			["reason", reason],
		];
		let level: Level = forced ? "warn" : "info";
		if (forced) {
			attrs.push(["phase", this.#phase]);
			if (this.#current !== "") attrs.push(["step", this.#current]);
		}
		if (cause.error !== undefined) {
			if (!forced) level = "error";
			attrs.push(["error.type", classOf(cause.error)], ["error", asError(cause.error)]);
		}
		if (cause.signal !== undefined) attrs.push(["signal", cause.signal]);
		if (cause.task !== undefined) attrs.push(["task", cause.task]);
		this.#reason = reason;
		this.log.event("process.stop", attrs, { level });
	}
}
