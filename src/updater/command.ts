// The app's update commands over an Updater: `update [version] [--check]` and `updates history`.
import { abortSignal, type Command, commandPath, group, leaf, output } from "../cli/cli.ts";
import { Failure } from "../failure/failure.ts";
import type { Outcome, Updater } from "./updater.ts";

/** Adds `update` and `updates history` under parent (the root, as a rule). */
/** Adds `update` and `updates history`. updater is called only when one of them runs, so building the tree loads no settings. */
export function updateCommands(parent: Command, updater: () => Updater): void {
	leaf(parent, "update", "install the latest release, or the one named; it runs from the next start", { formats: ["text", "json"] })
		.argument("[version]", "a release tag such as v1.2.3, older than the running one too")
		.option("--check", "only report whether a newer release exists; change nothing")
		.action(async (version, opts) => {
			const signal = abortSignal();
			const check = (opts as { check?: boolean }).check === true;
			const named = version as string | undefined;
			if (check && named !== undefined) {
				throw new Failure("usage", "--check compares with the latest release and takes no version", `drop --check to install ${named}`);
			}
			const outcome = check ? await updater().check({ signal }) : await updater().update({ version: named, signal });
			const out = output();
			if (out.format === "json") out.json(outcome);
			else out.text(say(outcome, commandPath()));
		});

	const updates = group(parent, "updates", "what the updater did");
	leaf(updates, "history", "list the installed updates, oldest first", { formats: ["text", "json"] }).action(() => {
		const entries = updater().history();
		const out = output();
		if (out.format === "json") out.json(entries);
		else if (entries.length === 0) out.text("no update recorded\n");
		else out.text(entries.map((e) => `${e.time} ${e.from} -> ${e.to} ${e.mode}\n`).join(""));
	});
}

function say(o: Outcome, command: string): string {
	switch (o.status) {
		case "available":
			return `${o.release} is available; ${o.running} runs. Install it: ${command}\n`;
		case "current":
			return `${o.running} runs; no newer release\n`;
		case "pending":
			return `${o.installed} is installed and runs from the next start; ${o.running} runs now\n`;
		case "updated":
			return `installed ${o.installed}; it runs from the next start; ${o.running} runs now\n`;
	}
}
