// A leaf's action as the kit runs it: the format check and the action inside one command unit
// of work, with the leaf's Output in scope.
import type { CommandUnknownOpts } from "@commander-js/extra-typings";
import { Failure } from "../failure/failure.ts";
import { command } from "../work/work.ts";
import { pathOf, scope } from "./context.ts";
import { type Format, formatList, newOutput } from "./output.ts";

/** The name of the root's output flag. */
export const FORMAT_FLAG = "format";

/** Runs a leaf's action; called by commander with the run's scope active. */
export async function runLeaf(cmd: CommandUnknownOpts, formats: readonly Format[], action: () => unknown): Promise<void> {
	const ex = scope.getStore()?.ex;
	if (ex === undefined) throw new TypeError("cli: run the tree through execute or runCli");
	ex.ran = true;
	await command(
		pathOf(cmd),
		flagsOf(cmd),
		async () => {
			const out = newOutput(ex.stdout, selectFormat(cmd, formats));
			await scope.run({ ex, leaf: { cmd, out } }, action);
		},
		{ logger: ex.log },
	);
}

/** --format as given, checked against the declaration; not given means the first. An empty value is refused like any other. */
function selectFormat(cmd: CommandUnknownOpts, formats: readonly Format[]): Format {
	const root = rootOf(cmd);
	if (root.getOptionValueSource(FORMAT_FLAG) !== "cli") return formats[0] as Format;
	const value = String(root.getOptionValue(FORMAT_FLAG));
	const chosen = formats.find((format) => format === value);
	if (chosen !== undefined) return chosen;
	const path = [root.name(), pathOf(cmd)].join(" ");
	throw new Failure("usage", `--format ${JSON.stringify(value)} is not a format of \`${path}\``, `use --format with one of: ${formatList(formats)}`, {
		details: { command: pathOf(cmd), formats: [...formats] },
	});
}

/** The flags the user gave, "--name" each, sorted, for args.flags; the inherited --format included. */
export function flagsOf(cmd: CommandUnknownOpts): string[] {
	const names: string[] = [];
	for (let at: CommandUnknownOpts | null = cmd; at !== null; at = at.parent) {
		for (const option of at.options) {
			if (at.getOptionValueSource(option.attributeName()) === "cli") names.push(option.long ?? option.short ?? option.name());
		}
	}
	return [...new Set(names)].sort();
}

function rootOf(cmd: CommandUnknownOpts): CommandUnknownOpts {
	let at = cmd;
	while (at.parent !== null) at = at.parent;
	return at;
}
