// What a run of the tree carries to its hooks and its leaf without parameters: the streams, the
// abort signal and, inside a leaf, the command and its Output.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Readable } from "node:stream";
import type { CommandUnknownOpts } from "@commander-js/extra-typings";
import type { Logger } from "../logging/logging.ts";
import { fdWriter, type Output, type Writer } from "./output.ts";

/** One execute call. */
export type Execution = {
	log: Logger;
	stdin: Readable;
	stdout: Writer;
	stderr: Writer;
	signal: AbortSignal;
	/** The deepest command the parse reached. */
	current: CommandUnknownOpts;
	/** The kit's first preAction hook ran: what fails after it is a hook's error, not a parse error. */
	hooksStarted: boolean;
	/** A leaf's action was reached. */
	ran: boolean;
};

type Scope = { ex: Execution; leaf?: { cmd: CommandUnknownOpts; out: Output } };

export const scope = new AsyncLocalStorage<Scope>();

const stderrWriter = fdWriter(2);
const never = new AbortController().signal;

/** The Output of the leaf running now. Outside a leaf's action it throws a TypeError. */
export function output(): Output {
	const leaf = scope.getStore()?.leaf;
	if (leaf === undefined) throw new TypeError("output: called outside a command's action");
	return leaf.out;
}

/** The input stream execute was given (process.stdin by default); outside execute, process.stdin. */
export function stdin(): Readable {
	return scope.getStore()?.ex.stdin ?? process.stdin;
}

/** The stream for prompts, progress and diagnostics; stdout stays the result. Outside execute, file descriptor 2. */
export function stderr(): Writer {
	return scope.getStore()?.ex.stderr ?? stderrWriter;
}

/** The signal execute was given (app.signal under run): aborted on Ctrl+C. Outside execute, one that never aborts. */
export function abortSignal(): AbortSignal {
	return scope.getStore()?.ex.signal ?? never;
}

/** The full path of the leaf running now, with the tool's name ("tool auth set-key"), for a next step; "" outside a leaf. */
export function commandPath(): string {
	const cmd = scope.getStore()?.leaf?.cmd;
	return cmd === undefined ? "" : fullPath(cmd);
}

/** The command's path from the root, the root's name included. */
export function fullPath(cmd: CommandUnknownOpts): string {
	const names: string[] = [];
	for (let at: CommandUnknownOpts | null = cmd; at !== null; at = at.parent) names.unshift(at.name());
	return names.join(" ");
}

/** The command's path below the root ("messages search"); "" for the root. */
export function pathOf(cmd: CommandUnknownOpts): string {
	return fullPath(cmd).split(" ").slice(1).join(" ");
}
