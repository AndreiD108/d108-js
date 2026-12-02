import type { Logger } from "../logging/logger.ts";
import { runtimeInfo } from "../logging/runtime.ts";

/** What process.start writes for the value of a flag named in redactFlags. */
export const REDACTED = "redacted";

/**
 * A copy of argv for process.start: the value of each long flag in names becomes REDACTED, as
 * `--name value` or `--name=value`, wherever it stands. A value is the next argument whatever it
 * starts with, as for a string flag. argv[0] (the runtime or the binary) is never a flag.
 */
export function commandArgs(argv: readonly string[], names: readonly string[]): string[] {
	const out = [...argv];
	for (let i = 1; i < out.length; i++) {
		for (const name of names) {
			const flag = `--${name}`;
			if (out[i] === flag && i + 1 < out.length) {
				i++;
				out[i] = REDACTED;
				break;
			}
			if (out[i]?.startsWith(`${flag}=`)) {
				out[i] = `${flag}=${REDACTED}`;
				break;
			}
		}
	}
	return out;
}

/** Writes process.start: the executable, the arguments with redactFlags' values redacted, the runtime. */
export function writeStart(log: Logger, redactFlags: readonly string[]): void {
	const runtime = runtimeInfo();
	log.event("process.start", {
		"process.executable.path": process.execPath,
		"process.command_args": commandArgs(process.argv, redactFlags),
		"process.runtime.name": runtime.name,
		"process.runtime.version": runtime.version,
	});
}
