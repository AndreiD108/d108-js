// The logging part against the real things: logcheck over what it writes, several processes on
// one file, and a process whose output the environment chooses.
import { spawn, spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkLines, findLogcheck } from "../../src/contracttest/contracttest.ts";
import { type Attrs, MAX_LINE_BYTES } from "../../src/logging/logging.ts";
import { testEnv } from "../../src/paths/paths.ts";
import { corpusRunner, loadCorpus } from "../corpus.ts";
import { withTempDir } from "../helpers.ts";
import { capture, NO_LOG_ENV, type Parsed, parse } from "../logs.ts";
import type { Suite } from "../suite.ts";

const CHILD = fileURLToPath(new URL("./log-child.ts", import.meta.url));
const DATED = /^golden\.\d{4}-\d{2}-\d{2}\.jsonl$/;

/** The environment of a child: this one's, without the variables a logger reads, then vars. */
function childEnv(vars: Record<string, string>): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...process.env };
	for (const name of Object.keys(NO_LOG_ENV)) delete env[name];
	return { ...env, ...vars };
}

type Exit = { code: number | null; stdout: string; stderr: string };

/** Runs the child on the runtime that runs this lane. It starts to read the child's stdout after readDelayMs. */
function runChild(args: string[], vars: Record<string, string> = {}, readDelayMs = 0): Promise<Exit> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [CHILD, ...args], { env: childEnv(vars), stdio: ["ignore", "pipe", "pipe"] });
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
		setTimeout(() => child.stdout.on("data", (chunk: Buffer) => out.push(chunk)), readDelayMs);
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() }));
	});
}

/** The lines of text, each with its newline; throws when the last one has none. */
function wholeLines(text: string): string[] {
	const lines = text.split("\n");
	if (lines.pop() !== "") throw new Error(`the last line has no newline: ${text.slice(-80)}`);
	return lines.map((line) => `${line}\n`);
}

/** The one dated file of golden under dir. */
function datedFile(dir: string): string {
	const names = readdirSync(dir).filter((name) => DATED.test(name));
	if (names.length !== 1) throw new Error(`want one dated file in ${dir}, got ${readdirSync(dir).join(", ")}`);
	return join(dir, names[0] as string);
}

export function cases({ describe, test, expect }: Suite): void {
	const withLogcheck = test.skipIf(findLogcheck() === undefined);

	describe("logging against logcheck [missing: logcheck on PATH]", () => {
		withLogcheck("every line the corpus writes passes", async () => {
			const corpus = loadCorpus();
			const run = corpusRunner(corpus);
			const lines: string[] = [];
			for (const c of corpus.cases) lines.push(...(await run(c.call)));
			expect(lines).toHaveLength(15);
			checkLines(lines);
		});

		withLogcheck("lines with JavaScript's odd values pass", () => {
			const { log, lines } = capture({ level: "debug" });
			class Job {
				name = "reindex";
				items_done = 12;
			}
			const cyclic: Record<string, unknown> = { name: "loop" };
			cyclic.self = cyclic;
			const failed = new RangeError("outer", { cause: new Error("inner", { cause: "a string" }) });
			log.debug("numbers", { nan: Number.NaN, inf: Number.POSITIVE_INFINITY, zero: -0, big: 2n ** 70n, int: 2n ** 62n, float: 1.5e-7 });
			log.info("named", { sym: Symbol("s"), fn: () => 0, date: new Date(0), re: /a+/g, boxed: Object("s") });
			log.info("shapes", { job: new Job(), map: new Map([["k", { deep: [1, 2] }]]), set: new Set(["a"]), bytes: new Uint8Array([104, 105]), list: [1, "two", null, { three: 3 }], empty: {}, nothing: undefined, none: null });
			log.warn("text", { surrogate: "a\ud800b", emoji: "😀", control: "a\u0000\u001fb", quote: 'say "hi" \\ </script>' });
			log.error("failed", { cyclic, error: failed });
			log.fatal("gone", new TypeError("as the attributes") as unknown as Attrs);
			log.event("job.progress", { job: { name: "reindex", id: "j1", items_done: 3 }, timestamp: "kept apart", event_name: "also" }, { level: "warn", body: "slow" });
			log.info("cut", { pad: "é".repeat(60_000), other: "😀".repeat(20_000) });
			log.with({ unit_id: "u1" }).info("with");
			expect(lines).toHaveLength(9);
			checkLines(lines);
		});

		withLogcheck("8 processes that write one file leave 2400 whole lines", async () => {
			await withTempDir(async (dir) => {
				const exits = await Promise.all(Array.from({ length: 8 }, () => runChild(["burst", dir])));
				expect(exits.map((exit) => [exit.code, exit.stdout, exit.stderr])).toEqual(new Array(8).fill([0, "", ""]));
				const lines = wholeLines(readFileSync(datedFile(dir), "utf8"));
				expect(lines).toHaveLength(8 * 300);
				expect(lines.filter((line) => Buffer.byteLength(line) > MAX_LINE_BYTES)).toEqual([]);
				const byPid = new Map<unknown, unknown[]>();
				for (const line of lines.map(parse)) byPid.set(line["process.pid"], [...(byPid.get(line["process.pid"]) ?? []), line.i]);
				const inOrder = Array.from({ length: 300 }, (_, i) => i);
				expect([...byPid.values()]).toEqual(new Array(8).fill(inOrder));
				checkLines(lines);
			});
		});

		withLogcheck("LOG_OUTPUT=stdout writes JSON lines to a pipe, and nothing to stderr", async () => {
			const exit = await runChild(["env"], { LOG_OUTPUT: "stdout" });
			expect([exit.code, exit.stderr]).toEqual([0, ""]);
			const lines = wholeLines(exit.stdout);
			expect(lines.map(parse).map((line) => line.body || line.event_name)).toEqual(["from the child", "process.heartbeat"]);
			checkLines(lines);
		});

		withLogcheck("with no variable the lines go to the dated file in the app's log folder: file 0600, folder 0700", async () => {
			await withTempDir(async (dir) => {
				const { LOG_OUTPUT: _, ...dirs } = testEnv("GOLDEN", dir);
				const exit = await runChild(["env"], dirs);
				expect([exit.code, exit.stdout, exit.stderr]).toEqual([0, "", ""]);
				const file = datedFile(join(dir, "logs"));
				expect([statSync(file).mode & 0o777, statSync(join(dir, "logs")).mode & 0o777]).toEqual([0o600, 0o700]);
				const lines = wholeLines(readFileSync(file, "utf8"));
				expect(lines).toHaveLength(2);
				checkLines(lines);
			});
		});
	});

	describe("a process whose output the environment chooses", () => {
		test("LOG_OUTPUT=stderr writes text to stderr, and nothing to stdout or a file", async () => {
			await withTempDir(async (dir) => {
				const exit = await runChild(["env"], testEnv("GOLDEN", dir));
				expect([exit.code, exit.stdout]).toEqual([0, ""]);
				expect(exit.stderr).toMatch(/^\d\d:\d\d:\d\d\.\d{3} INFO from the child k=v\n\d\d:\d\d:\d\d\.\d{3} INFO process\.heartbeat\n$/);
				expect(readdirSync(dir)).toEqual([]);
			});
		});

		test("every line reaches a pipe whose reader is slow", async () => {
			const exit = await runChild(["flood", "400", "8000"], { LOG_OUTPUT: "stdout" }, 300);
			expect([exit.code, exit.stderr]).toEqual([0, ""]);
			const lines: Parsed[] = wholeLines(exit.stdout).map(parse);
			expect(lines.map((line) => line.i)).toEqual(Array.from({ length: 400 }, (_, i) => i));
			expect(lines.filter((line) => (line.pad as string).length !== 8000)).toEqual([]);
		});

		test("the child refuses a mode it does not know", () => {
			expect(spawnSync(process.execPath, [CHILD, "nothing"], { env: childEnv({}) }).status).toBe(2);
		});
	});
}
