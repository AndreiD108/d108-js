// The tree of a tool: root, groups and leaves on commander, contained so that it never exits the
// process or prints by itself, with the house help and the doctor leaf.
import { Command, type CommandUnknownOpts } from "@commander-js/extra-typings";
import { buildReport, reportJson, reportText } from "../doctor/doctor.ts";
import { Failure } from "../failure/failure.ts";
import type { Identity } from "../identity/identity.ts";
import { fullPath, output, scope, stderr } from "./context.ts";
import { helpCommands, incomplete } from "./errors.ts";
import { houseHelp } from "./help.ts";
import { FORMAT_FLAG, runLeaf } from "./leaf.ts";
import type { Format } from "./output.ts";

export type Tree = { id: Identity; ran: boolean; leaves: CommandUnknownOpts[] };

const trees = new WeakMap<CommandUnknownOpts, Tree>();
const leafFormats = new WeakMap<CommandUnknownOpts, readonly Format[]>();
const withAction = new WeakSet<CommandUnknownOpts>();

/** The tree a root made by root() heads; undefined for any other command. */
export function treeOf(cmd: CommandUnknownOpts): Tree | undefined {
	return trees.get(cmd);
}

export function hasAction(leaf: CommandUnknownOpts): boolean {
	return withAction.has(leaf);
}

export type RootOptions = {
	/** One line: what the tool is. The root's help shows description when given, else this. */
	summary?: string;
	/** The root's help text: what the tool is, one common flow, the output contract, how to get a leaf's help. */
	description?: string;
	/**
	 * Loads what doctor reports beyond the program, logging and telemetry: the app's loadConfig
	 * and openSecrets. Only the doctor leaf calls it, so no other command, help included, reads
	 * settings. A Failure it throws becomes the item "error" of a section "load", unless a
	 * section already shows its message, and doctor goes on; any other error fails doctor.
	 */
	doctorLoad?: () => unknown;
};

const FORMATS: readonly string[] = ["json", "jsonl", "text"];

/**
 * Makes the root of a tool from its identity: its name is the tool's. It carries the --format
 * flag, the `doctor` leaf and the `help` command. Run without a subcommand, or with an unknown
 * one, it is a usage failure that lists the commands. Build the tree with group and leaf, then
 * run it with execute.
 */
export function root(id: Identity, options: RootOptions = {}): Command<[], { format?: string }> {
	const cmd = new Command(id.name)
		.exitOverride()
		.configureOutput({
			writeOut: (text) => stderr().write(text),
			writeErr: () => {},
			outputError: () => {},
			getOutHasColors: () => false,
			getErrHasColors: () => false,
		})
		.configureHelp({ formatHelp: (c, helper) => houseHelp(c, helper, (x) => leafFormats.get(x)) })
		.helpCommand(false)
		.option(`--${FORMAT_FLAG} <format>`, "output format; each command's help lists the formats it accepts, the first is its default");
	if (options.summary !== undefined) cmd.summary(options.summary);
	cmd.description(options.description ?? options.summary ?? "");
	cmd.hook("preAction", () => {
		const ex = scope.getStore()?.ex;
		if (ex !== undefined) ex.hooksStarted = true;
	});
	holdSubcommands(cmd);
	refusePostAction(cmd);
	trees.set(cmd, { id, ran: false, leaves: [] });

	const help = cmd.command("help").summary("Help about any command").description("Help about any command").argument("[command...]");
	help.action((names) => showHelp(cmd, names));
	helpCommands.add(help);
	leaf(cmd, "doctor", "Report where the logs go and why, the level, the agent, tracing and the settings", { formats: ["text", "json"] }).action(async () => {
		const out = output();
		let failed: Failure | undefined;
		try {
			await options.doctorLoad?.();
		} catch (err) {
			if (!(err instanceof Failure)) throw err;
			failed = err;
		}
		const report = await buildReport(id);
		const shown = report.sections.some((s) => s.items.some((i) => i.key === "error" && i.value === failed?.message));
		if (failed !== undefined && !shown) report.sections.push({ name: "load", items: [{ key: "error", value: failed.message, note: failed.nextStep }] });
		out.text(out.format === "json" ? `${reportJson(report)}\n` : reportText(report));
	});
	return cmd;
}

/** Makes a command that only holds subcommands, at any depth. Run without one of them it is a usage failure that lists them. */
export function group(parent: CommandUnknownOpts, name: string, summary: string): Command {
	const cmd = child(parent, name, summary, "group");
	holdSubcommands(cmd);
	return cmd;
}

export type LeafOptions = {
	/** The formats the leaf accepts; the first is its default. Default ["json"]. */
	formats?: readonly Format[];
};

/**
 * Makes a leaf under parent: name is one word; declare its arguments and options on the result
 * with argument and option, then its action. The action runs inside one command unit of work
 * (command.run), after --format was checked against formats; it writes its result through
 * output() and throws a Failure to fail. Help, the envelope and prompts go to stderr().
 */
export function leaf(parent: CommandUnknownOpts, name: string, summary: string, options: LeafOptions = {}): Command {
	const formats = options.formats ?? ["json"];
	const call = `leaf(${JSON.stringify(name)})`;
	if (formats.length === 0) throw new TypeError(`${call}: at least one format`);
	for (const [i, format] of formats.entries()) {
		if (!FORMATS.includes(format)) throw new TypeError(`${call}: ${JSON.stringify(format)} is not json, jsonl or text`);
		if (formats.indexOf(format) !== i) throw new TypeError(`${call}: ${format} repeated`);
	}
	// A group allows excess arguments to name the unknown subcommand; children inherit it, a leaf must not.
	const cmd = child(parent, name, summary, "leaf").allowExcessArguments(false);
	leafFormats.set(cmd, [...formats]);
	const attach = cmd.action.bind(cmd) as (fn: (this: Command, ...args: unknown[]) => unknown) => Command;
	(cmd as { action: unknown }).action = (fn: (this: Command, ...args: unknown[]) => unknown) => {
		withAction.add(cmd);
		return attach(function (this: Command, ...args: unknown[]) {
			return runLeaf(cmd, formats, () => fn.apply(this, args));
		});
	};
	return cmd;
}

function child(parent: CommandUnknownOpts, name: string, summary: string, kind: string): Command {
	const call = `${kind}(${JSON.stringify(name)})`;
	if (!/^[^\s<>[\]]+$/.test(name)) throw new TypeError(`${call}: the name is one word; declare arguments with .argument()`);
	let top = parent;
	while (top.parent !== null) top = top.parent;
	const tree = trees.get(top);
	if (tree === undefined) throw new TypeError(`${call}: the parent is not in a tree made by root()`);
	if (leafFormats.has(parent)) throw new TypeError(`${call}: the parent is a leaf`);
	const cmd = parent.command(name).summary(summary).description(summary) as unknown as Command;
	refusePostAction(cmd);
	if (kind === "leaf") tree.leaves.push(cmd);
	return cmd;
}

// A postAction hook would run after the leaf's unit of work ended, so its failure would follow a
// command.run line that says ok.
function refusePostAction(cmd: CommandUnknownOpts): void {
	const hook = cmd.hook.bind(cmd) as (event: string, fn: (...args: never[]) => unknown) => unknown;
	(cmd as { hook: unknown }).hook = (event: string, fn: (...args: never[]) => unknown) => {
		if (event === "postAction") throw new TypeError(`${fullPath(cmd)}: the kit runs no postAction hook; do that work at the end of the action`);
		hook(event, fn);
		return cmd;
	};
}

// A root or group runs this action when no subcommand matched; preSubcommand records how deep
// the parse got, for the envelope and the command.run line of a usage failure.
function holdSubcommands(cmd: CommandUnknownOpts): void {
	cmd.allowExcessArguments(true);
	cmd.action(() => {
		throw incomplete(cmd, cmd.args);
	});
	cmd.hook("preSubcommand", (_parent, sub) => {
		const ex = scope.getStore()?.ex;
		if (ex !== undefined) ex.current = sub;
	});
}

/** The help command and `tool help ...`: the help of the named command on stderr; a name the tree does not have is a usage failure. */
export function showHelp(top: CommandUnknownOpts, names: readonly string[]): void {
	let target = top;
	let rest = [...names];
	for (let sub = find(target, rest[0]); sub !== undefined; sub = find(target, rest[0])) {
		target = sub;
		rest = rest.slice(1);
	}
	if (rest.length > 0 && target.commands.length > 0) throw incomplete(target, rest);
	stderr().write(target.helpInformation());
}

function find(cmd: CommandUnknownOpts, name: string | undefined): CommandUnknownOpts | undefined {
	return name === undefined ? undefined : cmd.commands.find((sub) => sub.name() === name);
}
