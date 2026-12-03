// The CLI kit of contract.md section 9.2, over commander: root makes the root of a tool from its
// identity (--format, doctor, help), group makes a command that only holds subcommands, leaf
// makes a command with arguments, options and an action. execute runs the tree once with given
// streams: each leaf's action runs inside one command unit of work, writes its result through
// output() in the selected format, and throws a Failure to fail; the envelope goes to stderr and
// the Failure comes back for run to exit with its code. The app does not import commander.
//
//	const id = createIdentity("tool");
//	const top = root(id, { summary: "Messages from the terminal" });
//	leaf(group(top, "messages", "Read and search messages"), "search", "Search messages", { formats: ["text", "json"] })
//		.argument("<query>", "words to find")
//		.option("--limit <n>", "hits to return", positiveInt, 20)
//		.action(async (query, opts) => {
//			const hits = await search(query, opts.limit, abortSignal());
//			const out = output();
//			if (out.format === "json") out.json({ hits });
//			else out.text(hits.map((h) => `${h.channel}  ${h.text}\n`).join(""));
//		});
//	run(id, (app) => execute(top, process.argv.slice(2), { signal: app.signal }), { heartbeat: false });
//
// A parse function given to option or argument throws to refuse a value: that is a usage failure.
export type { Command } from "@commander-js/extra-typings";
export { abortSignal, commandPath, output, stderr, stdin } from "./context.ts";
export { type ExecuteOptions, execute } from "./execute.ts";
export { FORMAT_FLAG } from "./leaf.ts";
export type { Format, Output, Writer } from "./output.ts";
export { readSecret } from "./secret.ts";
export { group, type LeafOptions, leaf, type RootOptions, root } from "./tree.ts";
