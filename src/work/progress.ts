// job.progress for long jobs (contract.md section 3).
import { newUlid } from "../identity/ulid.ts";
import type { Logger } from "../logging/logging.ts";
import { loggerOf } from "./unit.ts";

/** The longest silence between two job.progress lines while done is called, in milliseconds. */
export const PROGRESS_INTERVAL_MS = 10_000;

export type ProgressOptions = {
	/** Writes the lines; default the logger of withLogger around the constructor call. */
	logger?: Logger;
	/** The clock of the interval rule, in milliseconds; for tests. */
	now?: () => number;
};

/**
 * One job run's job.progress lines: every total/20 items (at least 1), when PROGRESS_INTERVAL_MS
 * has passed since the last line, and when the count reaches total. With a total of 0 (unknown)
 * only the interval rule applies and job.items_total is left out. job.id is a ULID per run.
 */
export class Progress {
	readonly id: string = newUlid();
	readonly #log: Logger;
	readonly #name: string;
	readonly #total: number;
	readonly #every: number;
	readonly #now: () => number;
	#done = 0;
	#lastLine = 0;
	#lastAt: number;

	constructor(jobName: string, total: number, options: ProgressOptions = {}) {
		this.#log = loggerOf(options);
		this.#name = jobName;
		this.#total = total;
		this.#every = Math.max(1, Math.floor(total / 20));
		this.#now = options.now ?? (() => performance.now());
		this.#lastAt = this.#now();
	}

	/** Adds n finished items and writes job.progress when a rule says so. */
	done(n = 1): void {
		this.#done += n;
		const now = this.#now();
		const total = this.#total;
		const due =
			(total > 0 && this.#done >= total && this.#lastLine < total) ||
			(total > 0 && Math.floor(this.#done / this.#every) > Math.floor(this.#lastLine / this.#every)) ||
			now - this.#lastAt >= PROGRESS_INTERVAL_MS;
		if (!due) return;
		this.#lastLine = this.#done;
		this.#lastAt = now;
		const attrs: [string, unknown][] = [
			["job.name", this.#name],
			["job.id", this.id],
			["job.items_done", this.#done],
		];
		if (total > 0) attrs.push(["job.items_total", total]);
		this.#log.event("job.progress", attrs);
	}
}
