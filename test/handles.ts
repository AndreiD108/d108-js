// Counts the timers code creates, for cases that must show a part created none.

/** Runs body and returns how many setTimeout and setInterval calls it made. */
export function countTimers(body: () => void): number {
	const { setTimeout: timeout, setInterval: interval } = globalThis;
	let count = 0;
	globalThis.setTimeout = ((...args: Parameters<typeof timeout>) => {
		count++;
		return timeout(...args);
	}) as typeof timeout;
	globalThis.setInterval = ((...args: Parameters<typeof interval>) => {
		count++;
		return interval(...args);
	}) as typeof interval;
	try {
		body();
	} finally {
		globalThis.setTimeout = timeout;
		globalThis.setInterval = interval;
	}
	return count;
}
