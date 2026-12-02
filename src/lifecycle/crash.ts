// The JS crash path of contract.md section 9.1: after an uncaught exception or an unhandled
// rejection no stop step runs and no application code is waited for. process.crash is written
// at once, the SDKs get a 2 s flush, and the process exits 1.
import { writeSync } from "node:fs";
import type { Identity } from "../identity/identity.ts";
import { safeString } from "../logging/value.ts";
import { asError } from "../work/unit.ts";
import type { Sequence } from "./sequence.ts";

/** The bound of the flush after a crash. */
export const CRASH_FLUSH_MS = 2_000;

function stderr(text: string): void {
	try {
		writeSync(2, text);
	} catch {
		// Nowhere left to write.
	}
}

/**
 * Writes process.crash through the run's logger. When that throws, a reduced line goes to
 * stderr: the fixed keys, exit_code and exception.*, nothing of the unit of work.
 */
export function writeCrash(seq: Sequence, id: Identity, thrown: unknown, fallback: (text: string) => void = stderr): void {
	try {
		seq.crash(thrown);
	} catch {
		const error = asError(thrown);
		const line = {
			timestamp: new Date().toISOString(),
			severity_number: 21,
			severity_text: "FATAL",
			event_name: "process.crash",
			body: "",
			"service.name": id.name,
			"service.version": id.version,
			"service.instance.id": id.instanceId,
			"process.pid": id.pid,
			exit_code: 1,
			"exception.type": safeString(error.name),
			"exception.message": safeString(error.message),
			"exception.stacktrace": safeString(error.stack),
		};
		fallback(`${JSON.stringify(line)}\n`);
	}
}

/**
 * Turns uncaughtException and unhandledRejection into the crash path. exit ends the process; a
 * crash while one is already exiting is an ERROR line. Returns whether a crash happened, so the
 * stop sequence does not exit with its own code under it.
 */
export function catchCrashes(seq: Sequence, id: Identity, flush: (boundMs: number) => Promise<unknown>, exit: (code: number) => void): () => boolean {
	let crashing = false;
	const onCrash = (thrown: unknown) => {
		if (crashing) {
			try {
				seq.log.error("crash while the process exits after a crash", { error: asError(thrown) });
			} catch {
				// The first crash's exit is already on its way.
			}
			return;
		}
		crashing = true;
		setTimeout(() => exit(1), CRASH_FLUSH_MS);
		writeCrash(seq, id, thrown);
		flush(CRASH_FLUSH_MS).then(
			() => exit(1),
			() => exit(1),
		);
	};
	process.on("uncaughtException", onCrash);
	process.on("unhandledRejection", onCrash);
	return () => crashing;
}
