// Where a serialized line is written: a file descriptor (stdout, stderr), a function (tests), or
// the dated files of contract.md section 5. Every write is synchronous, so a line is whole
// before the call returns and the crash path needs no second writer.
import { closeSync, fstatSync, mkdirSync, openSync, readdirSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { type Clock, utcDate } from "./clock.ts";
import type { Attrs, Level } from "./line.ts";

/** What a sink needs to know about a line besides its text. */
export type Meta = { level: Level; event: string };

export type Sink = {
	write(line: string, meta: Meta): void;
};

/** One write(2): returns the bytes written, throws as node:fs does. */
export type WriteFn = (fd: number, data: Uint8Array, offset: number, length: number) => number;

const systemWrite: WriteFn = (fd, data, offset, length) => writeSync(fd, data, offset, length);

/** Makes the line for an event the sink writes about itself (log.capped, log.dropped). */
export type EventFormatter = (level: Level, event: string, attrs: Attrs) => string;

const NS_PER_DAY = 86_400_000_000_000n;
const EAGAIN_WAIT_MS = 10;
const EAGAIN_WAITS = 100;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

/** Hands each line to a function; for tests and for a caller that collects lines. */
export class WriterSink implements Sink {
	readonly #writer: (line: string) => void;

	constructor(writer: (line: string) => void) {
		this.#writer = writer;
	}

	write(line: string): void {
		this.#writer(line);
	}
}

/**
 * Writes each line to a file descriptor until all of it is written. A pipe that is full and not
 * blocking (EAGAIN) is waited for, up to a second per line; any other failure loses the line,
 * since the descriptor is the logger's own output and there is nowhere to report it. When a line
 * is given up after a part of it was written, the next line starts with a newline, so it does
 * not join the cut one.
 */
export class FdSink implements Sink {
	readonly #fd: number;
	readonly #write: WriteFn;
	/** The last line was given up after a part of it was written. */
	#cut = false;

	constructor(fd: number, write: WriteFn = systemWrite) {
		this.#fd = fd;
		this.#write = write;
	}

	write(line: string): void {
		const data = Buffer.from(this.#cut ? `\n${line}` : line);
		// Bytes of the line itself that were written; the newline in front of it does not count.
		const written = (offset: number) => offset - (this.#cut ? 1 : 0);
		let offset = 0;
		let waits = 0;
		while (offset < data.length) {
			try {
				offset += this.#write(this.#fd, data, offset, data.length - offset);
			} catch (thrown) {
				if ((thrown as NodeJS.ErrnoException).code !== "EAGAIN" || waits >= EAGAIN_WAITS) {
					if (written(offset) > 0) this.#cut = true;
					else if (offset > 0) this.#cut = false;
					return;
				}
				waits++;
				Atomics.wait(sleepCell, 0, 0, EAGAIN_WAIT_MS);
			}
		}
		this.#cut = false;
	}
}

export type FileSinkOptions = {
	dir: string;
	/** The service name: the files are <name>.<YYYY-MM-DD>.jsonl. */
	name: string;
	/** The size cap of a day's file; 0 removes it. */
	maxBytes: number;
	/** How many days of files stay; 0 keeps every file. */
	keepDays: number;
	now: Clock;
	format: EventFormatter;
	write?: WriteFn;
};

/**
 * Appends lines to <dir>/<name>.<YYYY-MM-DD>.jsonl: the UTC date checked on every write, one
 * write per line on an append descriptor (so several processes can share the file), a retention
 * sweep at the start and once a day, the size cap, and a log.dropped count after failed writes.
 * The constructor throws when today's file cannot be opened; later failures only count.
 */
export class FileSink implements Sink {
	readonly #options: FileSinkOptions;
	readonly #write: WriteFn;
	#fd = -1;
	#date = "";
	#capped = false;
	#dropped = 0;
	#lastSweep = 0n;

	constructor(options: FileSinkOptions) {
		this.#options = options;
		this.#write = options.write ?? systemWrite;
		const now = options.now();
		this.#rotate(now);
		this.#sweep(now);
	}

	/** Lines lost since the last log.dropped line. */
	get dropped(): number {
		return this.#dropped;
	}

	/** Counts a line that never reached write, so the next log.dropped includes it. */
	drop(): void {
		this.#dropped++;
	}

	write(line: string, meta: Meta): void {
		const { maxBytes, now, format } = this.#options;
		const time = now();
		try {
			this.#rotate(time);
		} catch {
			this.#dropped++;
			return;
		}
		if (time - this.#lastSweep >= NS_PER_DAY) this.#sweep(time);
		if (maxBytes > 0) {
			const size = this.#size();
			if (size >= maxBytes + Math.floor(maxBytes / 10)) return;
			if (size >= maxBytes) {
				if (!this.#capped) {
					this.#capped = true;
					this.#raw(format("warn", "log.capped", { size_bytes: size }));
				}
				if (!hasPriority(meta)) return;
			}
		}
		if (this.#dropped > 0) {
			const count = this.#dropped;
			this.#dropped = 0;
			if (!this.#raw(format("warn", "log.dropped", { count }))) {
				this.#dropped += count;
				return;
			}
		}
		this.#raw(line);
	}

	/** Opens the file of the instant's UTC date when it is not the open one. */
	#rotate(time: bigint): void {
		const date = utcDate(time);
		if (this.#fd >= 0 && date === this.#date) return;
		const { dir, name } = this.#options;
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const fd = openSync(join(dir, `${name}.${date}.jsonl`), "a", 0o600);
		if (this.#fd >= 0) {
			try {
				closeSync(this.#fd);
			} catch {
				// The old day's file is done with; a close error changes nothing for the new one.
			}
		}
		this.#fd = fd;
		this.#date = date;
		this.#capped = false;
	}

	#size(): number {
		try {
			return fstatSync(this.#fd).size;
		} catch {
			return 0;
		}
	}

	/**
	 * Writes one line with one write call. A short write gets a newline, best effort, so the next
	 * line starts clean; the cut line counts as dropped.
	 */
	#raw(line: string): boolean {
		const data = Buffer.from(line);
		let written = 0;
		try {
			written = this.#write(this.#fd, data, 0, data.length);
			if (written === data.length) return true;
		} catch {
			// Counted below.
		}
		if (written > 0) {
			try {
				this.#write(this.#fd, NEWLINE, 0, 1);
			} catch {
				// Best effort: on a full disk the newline fails too.
			}
		}
		this.#dropped++;
		return false;
	}

	/** Deletes this service's files dated more than keepDays before the instant. */
	#sweep(time: bigint): void {
		this.#lastSweep = time;
		const { dir, name, keepDays } = this.#options;
		if (keepDays <= 0) return;
		const cutoff = utcDate(time - BigInt(keepDays) * NS_PER_DAY);
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			return;
		}
		for (const entry of entries) {
			const match = DATED_NAME.exec(entry);
			if (match === null || match[1] !== name || (match[2] as string) >= cutoff) continue;
			try {
				unlinkSync(join(dir, entry));
			} catch {
				// A file that stays is tried again on the next sweep.
			}
		}
	}
}

const NEWLINE = Buffer.from("\n");
const DATED_NAME = /^(.*)\.(\d{4}-\d{2}-\d{2})\.jsonl$/;

/** Whether a line still passes after the cap: process.* events and ERROR or worse. */
function hasPriority(meta: Meta): boolean {
	return meta.level === "error" || meta.level === "fatal" || meta.event.startsWith("process.");
}
