import { Failure } from "../../failure/failure.ts";

/** Stops an SDK provider within a bound. Fulfilment means the provider stopped, not that every export arrived. */
export type Shutdown = (timeoutMs?: number) => Promise<void>;

/** How long a shutdown waits when the caller names no bound. */
export const DEFAULT_SHUTDOWN_MS = 5000;

export const noShutdown: Shutdown = async () => {};

/**
 * Runs stop once and waits for it at most timeoutMs: a later call gets the first call's
 * promise. Past the bound it rejects with a timeout Failure and leaves stop running.
 */
export function boundedShutdown(what: string, stop: () => Promise<void>): Shutdown {
	let running: Promise<void> | undefined;
	return (timeoutMs = DEFAULT_SHUTDOWN_MS) => {
		running ??= stop();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<never>((_, reject) => {
			timer = setTimeout(
				() => reject(new Failure("timeout", `the ${what} did not stop within ${timeoutMs} ms`, "check that the agent answers on the OTLP endpoint")),
				timeoutMs,
			);
			timer.unref?.();
		});
		return Promise.race([running, late]).finally(() => clearTimeout(timer));
	};
}
