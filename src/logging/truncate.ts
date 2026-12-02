// The line limit of contract.md section 2.3. Lengths are UTF-8 bytes.
import type { Line } from "./line.ts";

/** The longest line written, newline included. */
export const MAX_LINE_BYTES = 64 << 10;

/** The shortest a string value is cut to. */
export const MIN_KEPT_BYTES = 256;

/**
 * Cuts string values until the serialized line fits MAX_LINE_BYTES: the longest string value
 * first (ties go to the key written first), cut in the middle by the excess, to no less than
 * MIN_KEPT_BYTES, each value at most once. It sets log.truncated when something was cut and
 * returns the serialized line. A line that cannot fit is returned as it is.
 */
export function truncate(line: Line): string {
	let out = line.json();
	if (fits(out)) return out;
	line.set("log.truncated", true);
	const cut = new Set<number>();
	for (;;) {
		out = line.json();
		const excess = Buffer.byteLength(out) - MAX_LINE_BYTES;
		if (excess <= 0) return out;
		const at = longestString(line, cut);
		const field = at < 0 ? undefined : line.fields[at];
		if (field === undefined) break;
		cut.add(at);
		field[1] = cutMiddle(field[1] as string, excess);
	}
	if (cut.size > 0) return out;
	line.unsetLast("log.truncated");
	return line.json();
}

function fits(serialized: string): boolean {
	// A UTF-16 unit is at most 3 bytes of UTF-8, so most lines need no byte count.
	return serialized.length * 3 <= MAX_LINE_BYTES || Buffer.byteLength(serialized) <= MAX_LINE_BYTES;
}

/** The index of the longest uncut string value above MIN_KEPT_BYTES, or -1. */
function longestString(line: Line, cut: Set<number>): number {
	let best = -1;
	let bestBytes = MIN_KEPT_BYTES;
	line.fields.forEach(([, value], at) => {
		if (typeof value !== "string" || cut.has(at)) return;
		const bytes = Buffer.byteLength(value);
		if (bytes > bestBytes) {
			best = at;
			bestBytes = bytes;
		}
	});
	return best;
}

/**
 * Removes about excess bytes from the middle of text, plus room for the sentinel, keeping equal
 * head and tail halves on character boundaries and at least MIN_KEPT_BYTES.
 */
export function cutMiddle(text: string, excess: number): string {
	const bytes = Buffer.from(text);
	const size = bytes.length;
	// The sentinel's own bytes count against the excess; its digit count depends on the total
	// removed, so it is sized from a first estimate.
	const sentinelBytes = Buffer.byteLength(sentinel(excess + Buffer.byteLength(sentinel(excess))));
	const keep = Math.max(size - excess - sentinelBytes, MIN_KEPT_BYTES);
	let head = Math.floor(keep / 2);
	while (head > 0 && !startsCharacter(bytes, head)) head--;
	let tail = size - (keep - head);
	while (tail < size && !startsCharacter(bytes, tail)) tail++;
	if (tail < head) tail = head;
	return `${bytes.toString("utf8", 0, head)}${sentinel(tail - head)}${bytes.toString("utf8", tail)}`;
}

function startsCharacter(bytes: Buffer, at: number): boolean {
	return ((bytes[at] ?? 0) & 0xc0) !== 0x80;
}

function sentinel(removed: number): string {
	return `…[${removed} bytes cut]…`;
}
