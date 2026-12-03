import { codeOf, Failure } from "../failure/failure.ts";
import { addSection } from "../doctor/doctor.ts";
import { replaceDial } from "../doctor/agentprobe.ts";
import { runCli } from "../clitest/clitest.ts";
import type { Suite } from "../../test/suite.ts";
import { sampleTree } from "../../test/clitree.ts";
import { execute } from "./execute.ts";
import { leaf, root } from "./tree.ts";
import { SAMPLE_ID } from "../../test/clitree.ts";

type Obj = Record<string, unknown>;

export function envelopeOf(expect: Suite["expect"], stderr: string): Obj {
	expect(stderr.endsWith("\n")).toBe(true);
	expect(stderr.indexOf("\n")).toBe(stderr.length - 1);
	const env = JSON.parse(stderr) as Obj;
	for (const key of ["class", "message", "next_step"]) expect(typeof env[key]).toBe("string");
	return env;
}

export function detailsOf(expect: Suite["expect"], stderr: string): Obj {
	return envelopeOf(expect, stderr).details as Obj;
}

export function commandRun(expect: Suite["expect"], lines: readonly Obj[]): Obj {
	const runs = lines.filter((line) => line.event_name === "command.run");
	expect(runs).toHaveLength(1);
	return runs[0] as Obj;
}

/** Runs body with doctor's probe refused at once. */
export async function probeOff<T>(body: () => Promise<T>): Promise<T> {
	const restore = replaceDial(() => Promise.reject(new Error("probe off in tests")));
	try {
		return await body();
	} finally {
		restore();
	}
}

const run = (args: string[], stdin = "") => probeOff(() => runCli(sampleTree(), args, { stdin }));

export function cases({ describe, test, expect }: Suite): void {
	describe("formats", () => {
		test("the first declared format is the default; json is one line written once", async () => {
			const r = await run(["messages", "search", "deploy"]);
			expect(r.exitCode).toBe(0);
			expect(r.stderr).toBe("");
			expect(r.stdout).toBe('{"hits":[{"channel":"general","text":"deploy one"},{"channel":"ops","text":"deploy two"}],"count":2}\n');
			const line = commandRun(expect, r.lines);
			expect([line.command, line.exit_code, line.outcome, line["args.flags"]]).toEqual(["messages search", 0, "ok", ""]);
		});

		test("a leaf without a declaration is json only", async () => {
			const ok = await run(["plain"]);
			expect([ok.exitCode, ok.stdout]).toEqual([0, '{"format":"json"}\n']);
			const refused = await run(["plain", "--format", "text"]);
			expect([refused.exitCode, refused.stdout]).toEqual([2, ""]);
			const env = envelopeOf(expect, refused.stderr);
			expect(env.class).toBe("usage");
			expect((env.details as Obj).formats).toEqual(["json"]);
		});

		test("--format selects jsonl and text, before or after the arguments; args.flags names the given flags sorted", async () => {
			const jsonl = await run(["messages", "search", "--format", "jsonl", "--force", "deploy"]);
			expect(jsonl.stdout).toBe('{"channel":"general","text":"deploy one"}\n{"channel":"ops","text":"deploy two"}\n');
			expect(commandRun(expect, jsonl.lines)["args.flags"]).toBe("--force --format");
			const text = await run(["messages", "search", "deploy", "--format=text"]);
			expect([text.exitCode, text.stdout]).toEqual([0, "general  deploy one\nops      deploy two\n"]);
		});

		test("an undeclared or empty --format is usage inside the unit of work", async () => {
			const r = await run(["messages", "search", "--format", "xml", "deploy"]);
			expect([r.exitCode, r.stdout]).toEqual([2, ""]);
			const env = envelopeOf(expect, r.stderr);
			expect(env.class).toBe("usage");
			expect(env.next_step).toContain("json (default), jsonl, text");
			const line = commandRun(expect, r.lines);
			expect([line.outcome, line["error.type"], line.exit_code]).toEqual(["error", "usage", 2]);
			const empty = await run(["messages", "search", "--format=", "deploy"]);
			expect([empty.exitCode, empty.stdout, envelopeOf(expect, empty.stderr).class]).toEqual([2, "", "usage"]);
		});

		test("a second json call is internal and the first object stays", async () => {
			const r = await run(["twice"]);
			expect([r.exitCode, r.stdout, envelopeOf(expect, r.stderr).class]).toEqual([1, '{"n":1}\n', "internal"]);
		});
	});

	describe("failures", () => {
		const classes = ["internal", "usage", "auth", "permission", "not_found", "conflict", "remote", "timeout", "cancelled", "terminated"];
		for (const cls of classes) {
			test(`a thrown ${cls} Failure is its envelope, its exit code and its error.type`, async () => {
				const r = await run(["fail", cls]);
				expect([r.exitCode, r.stdout]).toEqual([codeOf(cls), ""]);
				const env = envelopeOf(expect, r.stderr);
				expect([env.class, env.message, env.next_step]).toEqual([cls, "it failed", "try again"]);
				expect(env.details).toEqual({ code: 42, command: "fail" });
				const line = commandRun(expect, r.lines);
				expect([line.exit_code, line["error.type"]]).toEqual([codeOf(cls), cls]);
			});
		}

		test("an unclassed Error is internal with its message as details.cause and exception.message", async () => {
			const r = await run(["plainerr"]);
			const env = envelopeOf(expect, r.stderr);
			expect([r.exitCode, env.class, (env.details as Obj).cause]).toEqual([1, "internal", "disk on fire"]);
			expect(commandRun(expect, r.lines)["exception.message"]).toBe("disk on fire");
		});

		test("a thrown value that is not an Error is internal", async () => {
			const r = await run(["boom"]);
			expect([r.exitCode, r.stdout]).toEqual([1, ""]);
			const env = envelopeOf(expect, r.stderr);
			expect([env.class, (env.details as Obj).cause]).toEqual(["internal", "boom value"]);
			const line = commandRun(expect, r.lines);
			expect([line.outcome, line.exit_code]).toEqual(["error", 1]);
		});

		test("an aborted signal ends the leaf as cancelled: 130, a WARN line", async () => {
			const controller = new AbortController();
			controller.abort();
			const r = await probeOff(() => runCli(sampleTree(), ["wait"], { signal: controller.signal }));
			expect([r.exitCode, r.stdout, envelopeOf(expect, r.stderr).class]).toEqual([130, "", "cancelled"]);
			const line = commandRun(expect, r.lines);
			expect([line.outcome, line.exit_code, line.severity_text]).toEqual(["cancelled", 130, "WARN"]);
		});

		test("an abort while the leaf waits ends it", async () => {
			const controller = new AbortController();
			setTimeout(() => controller.abort(), 20);
			const r = await probeOff(() => runCli(sampleTree(), ["wait"], { signal: controller.signal }));
			expect(r.exitCode).toBe(130);
		});

		test("every envelope names the command; an own details.command is kept", async () => {
			const want: [string[], string][] = [
				[["fail", "remote"], "fail"],
				[["plainerr"], "plainerr"],
				[["boom"], "boom"],
				[["hook", "classed"], "hook"],
				[["mine"], "custom"],
			];
			for (const [args, command] of want) expect([args, detailsOf(expect, (await run(args)).stderr).command]).toEqual([args, command]);
		});
	});

	describe("usage", () => {
		const table: [string, string[], string, boolean][] = [
			["unknown flag", ["messages", "search", "--nope", "x"], "messages search", true],
			["missing argument", ["messages", "search"], "messages search", true],
			["excess argument", ["messages", "search", "x", "y"], "messages search", true],
			["unknown command", ["nothing"], "", false],
			["bare root", [], "", false],
			["bare group", ["messages"], "messages", true],
			["unknown sub", ["messages", "nothing"], "messages", true],
			["flag needs value", ["messages", "search", "x", "--limit"], "messages search", true],
			["parse function refuses", ["messages", "search", "x", "--limit", "many"], "messages search", true],
			["root flag no leaf", ["--format", "json"], "", false],
			["required flag", ["need"], "need", true],
		];
		for (const [name, args, command, unit] of table) {
			test(`${name}: usage envelope, exit 2, ${unit ? "one command.run" : "no line"}`, async () => {
				const r = await run(args);
				expect([r.exitCode, r.stdout]).toEqual([2, ""]);
				const env = envelopeOf(expect, r.stderr);
				expect(env.class).toBe("usage");
				expect(env.next_step).toContain("--help");
				expect((env.details as Obj).command).toBe(command);
				if (!unit) {
					expect(r.lines).toHaveLength(0);
					return;
				}
				const line = commandRun(expect, r.lines);
				expect([line.command, line["error.type"], line.exit_code]).toEqual([command, "usage", 2]);
			});
		}

		test("a hook's error keeps its class: cancelled, auth, internal", async () => {
			for (const [kind, cls] of [
				["cancel", "cancelled"],
				["classed", "auth"],
				["plain", "internal"],
			] as const) {
				const r = await run(["hook", kind]);
				expect([kind, r.exitCode, envelopeOf(expect, r.stderr).class]).toEqual([kind, codeOf(cls), cls]);
				const line = commandRun(expect, r.lines);
				expect([line["error.type"], line.command]).toEqual([cls, "hook"]);
			}
		});

		test("an incomplete command lists its subcommands with their summaries, help left out", async () => {
			const group = detailsOf(expect, (await run(["messages"])).stderr);
			expect(group.commands).toEqual({ search: "Search messages" });
			const top = detailsOf(expect, (await run([])).stderr).commands as Obj;
			expect(top.doctor).toContain("Report where the logs go");
			expect(top.help).toBeUndefined();
			expect(Object.keys(top).length).toBeGreaterThanOrEqual(5);
			expect(detailsOf(expect, (await run(["messages", "nothing"])).stderr).given).toBe("nothing");
		});
	});

	describe("help", () => {
		test("--help goes to stderr, exits 0, writes no line, shows formats and flags", async () => {
			const r = await run(["messages", "search", "--help"]);
			expect([r.exitCode, r.stdout, r.lines.length]).toEqual([0, "", 0]);
			for (const want of ["Usage:\n  tool messages search <query> [flags]\n", "Formats:\n  json (default), jsonl, text\n", "--force", "--format <format>", "<query>  words to find"]) {
				expect(r.stderr).toContain(want);
			}
		});

		test("the help command shows a group's help; root help has the summary and no completion", async () => {
			const group = await run(["help", "messages"]);
			expect([group.exitCode, group.stdout]).toEqual([0, ""]);
			expect(group.stderr).toContain("  search  Search messages\n");
			const top = await run(["--help"]);
			expect(top.exitCode).toBe(0);
			expect(top.stderr.startsWith("A sample tool\n\nUsage:\n  tool [command]\n")).toBe(true);
			expect(top.stderr).toContain("\n  where     ");
			expect(top.stderr).not.toContain("completion");
			expect((await run(["help"])).stderr).toBe(top.stderr);
		});

		test("help of a name the tree lacks is usage with the commands; a leaf's help ignores extra words", async () => {
			const unknown = await run(["help", "nothing"]);
			expect([unknown.exitCode, unknown.stdout, unknown.lines.length]).toEqual([2, "", 0]);
			const details = detailsOf(expect, unknown.stderr);
			expect([details.command, details.given]).toEqual(["", "nothing"]);
			expect((details.commands as Obj).doctor).toContain("Report");
			const deeper = await run(["help", "messages", "nothing"]);
			expect([deeper.exitCode, detailsOf(expect, deeper.stderr).command]).toEqual([2, "messages"]);
			const extra = await run(["help", "messages", "search", "extra"]);
			expect([extra.exitCode, extra.stderr.startsWith("Search messages\n")]).toEqual([0, true]);
		});
	});

	describe("tree", () => {
		test("doctor is in every tree: text by default, ordered JSON on request", async () => {
			const text = await run(["doctor"]);
			expect([text.exitCode, text.stderr]).toEqual([0, ""]);
			for (const want of ["program\n", "  name         tool\n", "logging\n", "  output  ", "  level   ", "telemetry\n", "  agent    ", "  tracing  "]) {
				expect(text.stdout).toContain(want);
			}
			expect(commandRun(expect, text.lines).command).toBe("doctor");
			const json = await run(["doctor", "--format", "json"]);
			expect(json.stdout.startsWith('{"program":{"name":')).toBe(true);
			const report = JSON.parse(json.stdout) as Record<string, Record<string, Obj>>;
			expect(report.program?.instance_id?.value).toBe("01ARZ3NDEKTSV4RRFFQ69G5FAV");
			expect(report.logging?.level?.source).toBe("level option");
		});

		test("doctorLoad runs for doctor only; its Failure leaves doctor running", async () => {
			let loads = 0;
			const tree = () => {
				const top = root(SAMPLE_ID, {
					doctorLoad: () => {
						loads++;
						addSection("settings", () => [{ key: "error", value: "bad config.json" }]);
						throw new Failure("usage", "bad config.json", "fix it");
					},
				});
				leaf(top, "plain", "Plain").action(() => {});
				return top;
			};
			const removeSettings = () => addSection("settings", () => [])();
			try {
				for (const args of [["--help"], ["plain"], ["plain", "--help"]]) await probeOff(() => runCli(tree(), args));
				expect(loads).toBe(0);
				const r = await probeOff(() => runCli(tree(), ["doctor", "--format", "json"]));
				expect([loads, r.exitCode]).toEqual([1, 0]);
				const report = JSON.parse(r.stdout) as Record<string, Record<string, Obj>>;
				expect([report.settings?.error?.value, report.load]).toEqual(["bad config.json", undefined]);
			} finally {
				removeSettings();
			}
			const unshown = root(SAMPLE_ID, {
				doctorLoad: () => {
					throw new Failure("usage", "update.interval is 30s; it is 1m to 168h", "set update.interval between 1m and 168h");
				},
			});
			const u = await probeOff(() => runCli(unshown, ["doctor", "--format", "json"]));
			const load = (JSON.parse(u.stdout) as Record<string, Record<string, Obj>>).load?.error;
			expect([u.exitCode, load?.value, load?.note]).toEqual([0, "update.interval is 30s; it is 1m to 168h", "set update.interval between 1m and 168h"]);
			const bug = root(SAMPLE_ID, { doctorLoad: () => { throw new TypeError("a bug"); } });
			expect((await probeOff(() => runCli(bug, ["doctor"]))).exitCode).not.toBe(0);
		});

		test("a tree runs once", async () => {
			const tree = sampleTree();
			await run(["plain"]);
			await probeOff(() => runCli(tree, ["plain"]));
			let thrown: unknown;
			await runCli(tree, ["plain"]).catch((caught: unknown) => {
				thrown = caught;
			});
			expect(thrown).toBeInstanceOf(TypeError);
		});

		test("a leaf with no action, a bad name, bad formats, a postAction hook and a leaf parent throw TypeErrors", async () => {
			const top = root(SAMPLE_ID);
			leaf(top, "bare", "No action");
			let thrown: unknown;
			await execute(top, ["bare"]).catch((caught: unknown) => {
				thrown = caught;
			});
			expect(thrown).toBeInstanceOf(TypeError);
			expect(String(thrown)).toContain("`tool bare` has no action");
			const other = root(SAMPLE_ID);
			expect(() => leaf(other, "two words", "x")).toThrow("one word");
			expect(() => leaf(other, "x", "x", { formats: [] })).toThrow("at least one format");
			expect(() => leaf(other, "x", "x", { formats: ["json", "json"] })).toThrow("repeated");
			expect(() => leaf(other, "x", "x", { formats: ["xml" as "json"] })).toThrow("not json, jsonl or text");
			expect(() => leaf(other, "post", "x").hook("postAction", () => {})).toThrow("no postAction hook");
			expect(() => other.hook("postAction", () => {})).toThrow("no postAction hook");
			const done = leaf(other, "done", "x");
			expect(() => leaf(done, "below", "x")).toThrow("the parent is a leaf");
		});

		test("stdin reaches the action", async () => {
			expect((await run(["stdin"], "hello")).stdout).toBe("hello\n");
		});
	});
}
