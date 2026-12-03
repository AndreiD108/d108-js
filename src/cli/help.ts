// Help in the house shape, Go's kit's layout: the description, Usage, Formats, Arguments, the
// subcommands sorted by name, Flags, Global Flags, then how to get a subcommand's help.
import type { Argument, CommandUnknownOpts, Help, Option } from "@commander-js/extra-typings";
import { fullPath } from "./context.ts";
import { type Format, formatList } from "./output.ts";

/** The help of cmd. formatsOf returns a leaf's declared formats, undefined for a group. */
export function houseHelp(cmd: CommandUnknownOpts, helper: Help, formatsOf: (cmd: CommandUnknownOpts) => readonly Format[] | undefined): string {
	const path = fullPath(cmd);
	const formats = formatsOf(cmd);
	const commands = [...helper.visibleCommands(cmd)].sort((a, b) => a.name().localeCompare(b.name()));
	const flags = helper.visibleOptions(cmd);
	const globals: Option[] = [];
	for (let at = cmd.parent; at !== null; at = at.parent) {
		globals.unshift(...helper.visibleOptions(at).filter((option) => option.long !== "--help"));
	}
	const blocks: string[] = [];
	const description = cmd.description() || cmd.summary();
	if (description !== "") blocks.push(description);

	const usage: string[] = [];
	if (formats !== undefined) {
		const args = cmd.registeredArguments.map(argTerm);
		usage.push([path, ...args, ...(flags.length > 0 || globals.length > 0 ? ["[flags]"] : [])].join(" "));
	}
	if (commands.length > 0) usage.push(`${path} [command]`);
	blocks.push(`Usage:\n${indent(usage)}`);
	if (formats !== undefined) blocks.push(`Formats:\n  ${formatList(formats)}`);

	const described = helper.visibleArguments(cmd).filter((arg) => arg.description !== "");
	if (described.length > 0) {
		blocks.push(`Arguments:\n${columns(described.map((arg) => [argTerm(arg), helper.argumentDescription(arg)]))}`);
	}
	if (commands.length > 0) {
		blocks.push(`Available Commands:\n${columns(commands.map((sub) => [sub.name(), helper.subcommandDescription(sub)]))}`);
	}
	if (flags.length > 0) blocks.push(`Flags:\n${columns(flags.map((o) => [helper.optionTerm(o), helper.optionDescription(o)]))}`);
	if (globals.length > 0) blocks.push(`Global Flags:\n${columns(globals.map((o) => [helper.optionTerm(o), helper.optionDescription(o)]))}`);
	if (commands.length > 0) blocks.push(`Use "${path} [command] --help" for more information about a command.`);
	return `${blocks.join("\n\n")}\n`;
}

function argTerm(arg: Argument): string {
	const name = `${arg.name()}${arg.variadic ? "..." : ""}`;
	return arg.required ? `<${name}>` : `[${name}]`;
}

function indent(lines: readonly string[]): string {
	return lines.map((line) => `  ${line}`).join("\n");
}

function columns(rows: readonly (readonly [string, string])[]): string {
	const width = Math.max(...rows.map(([term]) => term.length));
	return indent(rows.map(([term, text]) => (text === "" ? term : `${term.padEnd(width)}  ${text}`)));
}
