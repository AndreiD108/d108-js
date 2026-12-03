// The result's one way out (contract.md section 9.2): a command writes stdout only through its
// Output, in the format the user selected, each call as one write.
import { writeSync } from "node:fs";
import { Failure } from "../failure/failure.ts";

/** An output format a command declares and the user selects with --format. */
export type Format = "json" | "jsonl" | "text";

/** Where bytes go: process.stdout and process.stderr fit, and so does any object with write. */
export type Writer = { write(chunk: string): unknown };

/** What a leaf writes its result through. Nothing else writes to stdout. */
export type Output = {
	/** The format the user selected, or the command's default. */
	readonly format: Format;
	/** Writes value as one compact JSON line. A second call is an internal failure: a json result is one object. */
	json(value: unknown): void;
	/** Writes value as one JSON line, at once. */
	jsonl(value: unknown): void;
	/** Writes text as it is, at once. */
	text(text: string): void;
};

export function newOutput(writer: Writer, format: Format): Output {
	let wrote = false;
	return {
		format,
		json(value) {
			if (wrote) {
				throw new Failure("internal", "the command wrote a second JSON object", "report it: a json result is one object; stream with --format jsonl");
			}
			const line = encodeLine(value);
			wrote = true;
			write(writer, line);
		},
		jsonl(value) {
			write(writer, encodeLine(value));
		},
		text(text) {
			write(writer, text);
		},
	};
}

function encodeLine(value: unknown): string {
	let text: string | undefined;
	try {
		text = JSON.stringify(value);
	} catch (thrown) {
		const reason = thrown instanceof Error ? thrown.message : "not a JSON value";
		throw new Failure("internal", `the result cannot be encoded as JSON: ${reason}`, "report it with the command line", { cause: thrown });
	}
	if (text === undefined) {
		throw new Failure("internal", "the result cannot be encoded as JSON: it has no JSON form", "report it with the command line");
	}
	return `${text}\n`;
}

function write(writer: Writer, text: string): void {
	try {
		writer.write(text);
	} catch (thrown) {
		const reason = thrown instanceof Error ? thrown.message : "write failed";
		throw new Failure("internal", `writing the result to stdout failed: ${reason}`, "check what reads the command's stdout", { cause: thrown });
	}
}

/** Renders declared formats for help and next steps: "json (default), jsonl, text". */
export function formatList(formats: readonly Format[]): string {
	return formats.map((format, i) => (i === 0 ? `${format} (default)` : format)).join(", ");
}

const EAGAIN_WAITS = 1000;
const EAGAIN_WAIT_MS = 5;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

/**
 * A Writer on a file descriptor that has written every byte when write returns, so a
 * process.exit right after loses nothing. A full non-blocking pipe is waited on; any other
 * error is thrown.
 */
export function fdWriter(fd: number): Writer {
	return {
		write(chunk: string) {
			const data = Buffer.from(chunk);
			let offset = 0;
			let waits = 0;
			while (offset < data.length) {
				try {
					offset += writeSync(fd, data, offset, data.length - offset);
				} catch (thrown) {
					if ((thrown as NodeJS.ErrnoException).code !== "EAGAIN" || waits >= EAGAIN_WAITS) throw thrown;
					waits++;
					Atomics.wait(sleepCell, 0, 0, EAGAIN_WAIT_MS);
				}
			}
		},
	};
}
