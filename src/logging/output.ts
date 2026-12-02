// Which output and level the environment asks of the logger (contract.md section 5), each with
// what chose it, so `doctor` can print where the logs go and why.
import { existsSync, fstatSync, statSync } from "node:fs";
import { Failure } from "../failure/failure.ts";
import { envPrefix, type Identity } from "../identity/identity.ts";
import { pathsFor } from "../paths/paths.ts";
import type { Level } from "./line.ts";

/** The outputs of contract.md section 5. "stderr" renders text; the other two write JSON lines. */
export type Output = "stdout" | "file" | "stderr";

const OUTPUTS: readonly string[] = ["stdout", "file", "stderr"];
const LEVELS: readonly string[] = ["debug", "info", "warn", "error"];

/** What the environment asks of the logger (resolveLogSettings) or what a logger does (Logger.settings). */
export type Settings = {
	/** "writer" for a logger made with the writer option. */
	output: Output | "writer";
	/** What chose the output: the variable's name, the detection, "default", an option, or the fallback with its reason. */
	outputSource: string;
	/** The lowest level written. */
	level: Level;
	/** The variable that set the level, "default", or an option. */
	levelSource: string;
	/** The log folder, used when the output is "file". */
	dir: string;
	/**
	 * The usage failure for a variable with a value outside its set. createLogger ignores the bad
	 * value and says so once; a program that must refuse to start calls checkLogSettings.
	 */
	error: Failure | undefined;
};

/** What the detections read from the machine. Tests give their own. */
export type System = {
	stdoutFd: number;
	stderrFd: number;
	/** The files whose presence marks a container. */
	containerMarkers: readonly string[];
	/** The stdout of the container's first process. */
	containerLog: string;
};

export const SYSTEM: System = {
	stdoutFd: 1,
	stderrFd: 2,
	containerMarkers: ["/.dockerenv", "/run/.containerenv"],
	containerLog: "/proc/1/fd/1",
};

/**
 * Reads the environment for id in the contract's order: <APP>_LOG_OUTPUT, LOG_OUTPUT,
 * JOURNAL_STREAM naming stdout, stdout being the container's log, then the file;
 * <APP>_LOG_LEVEL, LOG_LEVEL, then info.
 */
export function resolveSettings(id: Identity, system: System = SYSTEM): Settings {
	const settings: Settings = {
		output: "file",
		outputSource: "default",
		level: "info",
		levelSource: "default",
		dir: pathsFor(id.name, { prefix: id.prefix }).logs,
		error: undefined,
	};
	const prefix = envPrefix(id);

	const output = firstSet([`${prefix}LOG_OUTPUT`, "LOG_OUTPUT"]);
	if (output !== undefined) {
		const [name, value] = output;
		if (OUTPUTS.includes(value)) {
			settings.output = value as Output;
			settings.outputSource = name;
		} else {
			settings.error = new Failure("usage", `${name}=${value} is not one of stdout, file, stderr`, `set ${name} to stdout, file or stderr, or unset it`, {
				details: { variable: name, value },
			});
		}
	}
	if (settings.outputSource === "default") {
		if (journalIsStdout(system)) {
			settings.output = "stdout";
			settings.outputSource = "JOURNAL_STREAM matches stdout";
		} else if (containerLogIsStdout(system)) {
			settings.output = "stdout";
			settings.outputSource = "stdout is the container's log";
		}
	}

	const level = firstSet([`${prefix}LOG_LEVEL`, "LOG_LEVEL"]);
	if (level !== undefined) {
		const [name, value] = level;
		if (LEVELS.includes(value.toLowerCase())) {
			settings.level = value.toLowerCase() as Level;
			settings.levelSource = name;
		} else {
			settings.error ??= new Failure("usage", `${name}=${value} is not one of debug, info, warn, error`, `set ${name} to debug, info, warn or error, or unset it`, {
				details: { variable: name, value },
			});
		}
	}
	return settings;
}

/** The first of the variables that is set and not empty. */
function firstSet(names: string[]): [name: string, value: string] | undefined {
	for (const name of names) {
		const value = process.env[name];
		if (value !== undefined && value !== "") return [name, value];
	}
	return undefined;
}

type FileId = { dev: bigint; ino: bigint };

function fileId(target: number | string): FileId | undefined {
	try {
		return typeof target === "number" ? fstatSync(target, { bigint: true }) : statSync(target, { bigint: true });
	} catch {
		return undefined;
	}
}

/** Whether systemd's JOURNAL_STREAM ("device:inode") names the file behind stdout: a service whose stdout is the journal. */
function journalIsStdout(system: System): boolean {
	const match = /^(\d+):(\d+)$/.exec(process.env.JOURNAL_STREAM ?? "");
	if (match === null) return false;
	const stdout = fileId(system.stdoutFd);
	return stdout !== undefined && stdout.dev === BigInt(match[1] as string) && stdout.ino === BigInt(match[2] as string);
}

/**
 * Whether the process runs in a container and its stdout is the container's log, the stdout of
 * PID 1. A command run by exec or piped inside the container has another stdout, so its result
 * is not mixed with log lines.
 */
function containerLogIsStdout(system: System): boolean {
	if (!system.containerMarkers.some((marker) => existsSync(marker))) return false;
	const log = fileId(system.containerLog);
	const stdout = fileId(system.stdoutFd);
	return log !== undefined && stdout !== undefined && log.dev === stdout.dev && log.ino === stdout.ino;
}
