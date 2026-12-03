// The sample tool of the CLI cases: a group with a leaf of three formats, leaves that fail in
// every way the kit must handle, and the built-in doctor. Go's cli_test.go has the same tree.
import { text } from "node:stream/consumers";
import { abortSignal, type Command, commandPath, group, leaf, output, readSecret, root, stderr, stdin } from "../src/cli/cli.ts";
import { Failure } from "../src/failure/failure.ts";
import type { Identity } from "../src/identity/identity.ts";

export const SAMPLE_ID: Identity = { name: "tool", version: "test", instanceId: "01ARZ3NDEKTSV4RRFFQ69G5FAV", pid: 4242, prefix: "" };

function positiveInt(value: string): number {
	if (!/^[1-9]\d*$/.test(value)) throw new Error(`--limit takes a positive integer, not ${JSON.stringify(value)}`);
	return Number(value);
}

export function sampleTree(id: Identity = SAMPLE_ID): Command<[], { format?: string }> {
	const top = root(id, { summary: "A sample tool" });
	const messages = group(top, "messages", "Read and search messages");
	leaf(messages, "search", "Search messages", { formats: ["json", "jsonl", "text"] })
		.argument("<query>", "words to find")
		.option("--force", "ignore the cache")
		.option("--limit <n>", "hits to return", positiveInt, 20)
		.action((query) => {
			const hits = [
				{ channel: "general", text: `${query} one` },
				{ channel: "ops", text: `${query} two` },
			];
			const out = output();
			if (out.format === "json") out.json({ hits, count: hits.length });
			else if (out.format === "jsonl") for (const hit of hits) out.jsonl(hit);
			else for (const hit of hits) out.text(`${hit.channel.padEnd(8)} ${hit.text}\n`);
		});
	leaf(top, "plain", "A leaf without a formats declaration").action(() => output().json({ format: output().format }));
	leaf(top, "twice", "Writes two JSON objects").action(() => {
		output().json({ n: 1 });
		output().json({ n: 2 });
	});
	leaf(top, "fail", "Throws the class named by its argument")
		.argument("<class>")
		.action((cls) => {
			throw new Failure(cls, "it failed", "try again", { details: { code: 42 } });
		});
	leaf(top, "plainerr", "Throws an unclassed error").action(() => {
		throw new Error("disk on fire");
	});
	leaf(top, "boom", "Throws a value that is not an Error").action(() => {
		throw "boom value";
	});
	leaf(top, "wait", "Ends when the run's signal aborts").action(async () => {
		const signal = abortSignal();
		await new Promise((resolve) => (signal.aborted ? resolve(undefined) : signal.addEventListener("abort", resolve, { once: true })));
		throw signal.reason;
	});
	leaf(top, "need", "Has a required flag")
		.requiredOption("--id <id>", "the id")
		.action(() => {});
	leaf(top, "hook", "Fails in a preAction hook with the error named by its argument")
		.argument("<kind>")
		.hook("preAction", (cmd) => {
			const kind = cmd.args[0];
			if (kind === "cancel") throw new DOMException("cancelled in the hook", "AbortError");
			if (kind === "classed") throw new Failure("auth", "no token", "log in");
			throw new Error("hook broke");
		})
		.action(() => {});
	leaf(top, "stdin", "Echoes stdin", { formats: ["text"] }).action(async () => {
		output().text(`${await text(stdin())}\n`);
	});
	leaf(top, "where", "Reports what the action sees in its scope")
		.argument("[thing]")
		.option("--limit <n>", "hits to return", positiveInt, 20)
		.action((_thing, opts, cmd) => {
			stderr().write("note\n");
			output().json({ changed: cmd.getOptionValueSource("limit") === "cli", limit: opts.limit, path: commandPath() });
		});
	leaf(top, "mine", "Fails with its own details.command").action(() => {
		throw new Failure("conflict", "taken", "pick another", { details: { command: "custom" } });
	});
	leaf(top, "secret", "Reads a secret").action(async () => {
		output().json({ secret: await readSecret("Key: ") });
	});
	return top;
}
