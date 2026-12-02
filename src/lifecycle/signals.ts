import { codeOf, HANGUP_EXIT_CODE } from "../failure/failure.ts";
import type { Sequence, SignalName } from "./sequence.ts";

/** The exit code of each signal that stops a run. */
export const SIGNAL_CODES: Readonly<Record<SignalName, number>> = {
	SIGINT: codeOf("cancelled"),
	SIGTERM: codeOf("terminated"),
	SIGHUP: HANGUP_EXIT_CODE,
};

/** Makes the first signal the stop cause; a signal after the sequence started forces the exit. */
export function watchSignals(seq: Sequence): void {
	for (const [signal, code] of Object.entries(SIGNAL_CODES) as [SignalName, number][]) {
		process.on(signal, () => {
			if (seq.stopping) seq.force(code);
			else seq.stop({ reason: "signal", code, signal });
		});
	}
}

/** The time between two process.heartbeat lines. */
export const HEARTBEAT_INTERVAL_MS = 60_000;

/** Writes process.heartbeat every intervalMs until the stop starts; the timer keeps no process alive. */
export function heartbeat(seq: Sequence, intervalMs = HEARTBEAT_INTERVAL_MS): void {
	const timer = setInterval(() => seq.log.event("process.heartbeat"), intervalMs);
	timer.unref?.();
	seq.signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}
