// One run of a tree with given streams: the result on stdout, help and the envelope on stderr,
// the classed Failure thrown for lifecycle's run to turn into the exit code.
import type { Readable } from "node:stream";
import { CommanderError, type CommandUnknownOpts } from "@commander-js/extra-typings";
import { writeEnvelope } from "../failure/failure.ts";
import { createLogger, currentLogger, type Logger } from "../logging/logging.ts";
import { command } from "../work/work.ts";
import { type Execution, fullPath, pathOf, scope } from "./context.ts";
import { classify, helpCommands, withCommand } from "./errors.ts";
import { flagsOf } from "./leaf.ts";
import { fdWriter, type Writer } from "./output.ts";
import { hasAction, showHelp, treeOf } from "./tree.ts";

export type ExecuteOptions = {
	/** Default process.stdin. */
	stdin?: Readable;
	/** Default file descriptor 1, written synchronously. */
	stdout?: Writer;
	/** Default file descriptor 2, written synchronously. */
	stderr?: Writer;
	/** Ends a leaf that waits on it: pass app.signal under run, so Ctrl+C cancels the command. Default: never aborts. */
	signal?: AbortSignal;
	/** The logger of the command.run line; default currentLogger(), else a new one for the tree's identity. */
	logger?: Logger;
};

/**
 * Runs the tree once with args (process.argv.slice(2) in main). It resolves when the command
 * succeeded or printed help. Otherwise it writes the error envelope to stderr and throws the
 * Failure, whose class gives the exit code: commander's errors and unknown or missing
 * subcommands are usage, a throw that is not a Failure is internal, an abort is cancelled. Every
 * envelope carries details.command, the path below the root, unless the Failure set its own.
 * A tree runs once: a second call throws a TypeError, so build a tree per run.
 *
 *	run(id, (app) => execute(buildTree(id), process.argv.slice(2), { signal: app.signal }), { heartbeat: false });
 */
export async function execute(root: CommandUnknownOpts, args: readonly string[], options: ExecuteOptions = {}): Promise<void> {
	const tree = treeOf(root);
	if (tree === undefined) throw new TypeError("execute: the root must come from root()");
	if (tree.ran) throw new TypeError("execute: this tree already ran; build a new tree for each run");
	tree.ran = true;
	for (const leaf of tree.leaves) {
		if (!hasAction(leaf)) throw new TypeError(`execute: \`${fullPath(leaf)}\` has no action`);
	}
	const ex: Execution = {
		log: options.logger ?? currentLogger() ?? createLogger(tree.id),
		stdin: options.stdin ?? process.stdin,
		stdout: options.stdout ?? fdWriter(1),
		stderr: options.stderr ?? fdWriter(2),
		signal: options.signal ?? new AbortController().signal,
		current: root,
		hooksStarted: false,
		ran: false,
	};
	try {
		await scope.run({ ex }, async () => {
			if (args[0] === "help") showHelp(root, args.slice(1));
			else await root.parseAsync([...args], { from: "user" });
		});
	} catch (thrown) {
		if (thrown instanceof CommanderError && thrown.exitCode === 0) return;
		const failure = withCommand(ex.current, ex.ran ? thrown : classify(ex, thrown));
		if (!ex.ran && !isKitCommand(root, ex.current)) {
			await command(
				pathOf(ex.current),
				flagsOf(ex.current),
				() => {
					throw failure;
				},
				{ logger: ex.log },
			).catch(() => {});
		}
		writeEnvelope(ex.stderr, failure);
		throw failure;
	}
}

// The root and the help command are not units of work: their failures write no command.run line.
function isKitCommand(root: CommandUnknownOpts, cmd: CommandUnknownOpts): boolean {
	return cmd === root || helpCommands.has(cmd);
}
