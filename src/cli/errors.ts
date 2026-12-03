// Usage failures of a tree and the classing of what a run threw before a leaf's action began.
import { CommanderError, type CommandUnknownOpts } from "@commander-js/extra-typings";
import { Failure, toFailure } from "../failure/failure.ts";
import { safeString } from "../logging/value.ts";
import type { Execution } from "./context.ts";
import { fullPath, pathOf } from "./context.ts";

/** The kit's help commands: neither a unit of work nor a subcommand to list. */
export const helpCommands = new WeakSet<CommandUnknownOpts>();

export function helpStep(cmd: CommandUnknownOpts): string {
	return `run \`${fullPath(cmd)} --help\` for the usage`;
}

/** A usage failure about cmd, with its help as the next step. */
export function usage(cmd: CommandUnknownOpts, message: string, cause: unknown): Failure {
	return new Failure("usage", message, helpStep(cmd), { details: { command: pathOf(cmd) }, cause });
}

/**
 * The usage failure of a root or group run without a leaf: the subcommand is missing or unknown.
 * details.commands maps each subcommand to its summary, so the caller picks without a second run.
 */
export function incomplete(cmd: CommandUnknownOpts, args: readonly string[]): Failure {
	const commands: Record<string, string> = {};
	for (const sub of cmd.createHelp().visibleCommands(cmd)) {
		if (!helpCommands.has(sub)) commands[sub.name()] = (sub.summary() || sub.description()).trim();
	}
	const given = args[0];
	const message = given === undefined ? `\`${fullPath(cmd)}\` needs a subcommand` : `\`${fullPath(cmd)}\` has no subcommand ${given}`;
	const details: Record<string, unknown> = { command: pathOf(cmd), commands };
	if (given !== undefined) details.given = given;
	return new Failure("usage", message, `use one of the commands in details.commands; ${helpStep(cmd)}`, { details });
}

/**
 * Classes what was thrown before a leaf's action began. commander's own errors are usage. Before
 * the kit's first preAction hook, what a parse function threw is usage too, unless it is a
 * Failure. From the hooks on, a throw keeps its class: cancelled, timeout or internal unless the
 * hook classed it.
 */
export function classify(ex: Execution, thrown: unknown): unknown {
	if (thrown instanceof CommanderError) return usage(ex.current, thrown.message.replace(/^error: /, ""), thrown);
	if (thrown instanceof Failure || ex.hooksStarted) return thrown;
	return usage(ex.current, thrown instanceof Error ? thrown.message : safeString(thrown), thrown);
}

/**
 * The Failure of what was thrown with details.command, cmd's path below the root; one that set
 * its own command keeps it. Throwing nothing, or a Failure of class ok, is an internal failure.
 */
export function withCommand(cmd: CommandUnknownOpts, thrown: unknown): Failure {
	let failure = toFailure(thrown);
	if (failure.class === "ok") failure = toFailure(new Error(`thrown: ${safeString(thrown)}`));
	if (failure.details !== undefined && "command" in failure.details) return failure;
	return new Failure(failure.class, failure.message, failure.nextStep, { details: { ...failure.details, command: pathOf(cmd) }, cause: thrown });
}
