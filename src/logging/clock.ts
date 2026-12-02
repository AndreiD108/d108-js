// The logger's clock. A line's timestamp has microseconds (contract.md section 2.1) and Date has
// milliseconds, so the clock is nanoseconds since the Unix epoch as a bigint: the wall clock's
// millisecond, with the digits below it from the monotonic clock.

/** Nanoseconds since the Unix epoch. */
export type Clock = () => bigint;

const NS_PER_MS = 1_000_000n;

/**
 * Makes a clock from a wall clock in milliseconds and a monotonic clock in nanoseconds. A reading
 * always lies inside the wall clock's current millisecond: when the monotonic estimate leaves it
 * (the wall clock was set, or the machine slept, which stops the monotonic clock), the clock
 * anchors again on the wall clock.
 */
export function makeClock(wallMs: () => number, monotonicNs: () => bigint): Clock {
	let anchorWall = BigInt(wallMs()) * NS_PER_MS;
	let anchorMonotonic = monotonicNs();
	return () => {
		const monotonic = monotonicNs();
		const wall = BigInt(wallMs()) * NS_PER_MS;
		const estimate = anchorWall + (monotonic - anchorMonotonic);
		if (estimate >= wall && estimate < wall + NS_PER_MS) return estimate;
		anchorWall = wall;
		anchorMonotonic = monotonic;
		return wall;
	};
}

/** The clock of this process. */
export const systemClock: Clock = makeClock(Date.now, process.hrtime.bigint);

/** Formats an instant as the line's timestamp: RFC 3339, UTC, six fraction digits, "Z". */
export function timestamp(ns: bigint): string {
	const iso = new Date(Number(ns / NS_PER_MS)).toISOString();
	const micros = (ns / 1000n) % 1000n;
	return `${iso.slice(0, 23)}${micros.toString().padStart(3, "0")}Z`;
}

/** The UTC date of an instant, "YYYY-MM-DD": the date in a log file's name. */
export function utcDate(ns: bigint): string {
	return new Date(Number(ns / NS_PER_MS)).toISOString().slice(0, 10);
}

/** The instant of an RFC 3339 timestamp, keeping fraction digits below the millisecond. For tests that fix the clock. */
export function parseInstant(text: string): bigint {
	const match = /^(.*?)(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/.exec(text);
	const ms = Date.parse(match === null ? text : `${match[1]}${match[3]}`);
	if (match === null || Number.isNaN(ms)) throw new RangeError(`parseInstant(${JSON.stringify(text)}): not an RFC 3339 timestamp`);
	const fraction = (match[2] ?? "").padEnd(9, "0").slice(0, 9);
	return BigInt(ms) * NS_PER_MS + BigInt(fraction);
}
