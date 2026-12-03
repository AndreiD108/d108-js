import { PassThrough, Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { runCli } from "../clitest/clitest.ts";
import { classOf } from "../failure/failure.ts";
import { createLogger } from "../logging/logging.ts";
import type { Suite } from "../../test/suite.ts";
import { SAMPLE_ID, sampleTree } from "../../test/clitree.ts";
import { commandRun, envelopeOf, probeOff } from "./cli.cases.ts";
import { abortSignal, commandPath, output, stderr, stdin } from "./context.ts";
import { execute } from "./execute.ts";

const run = (args: string[], input = "") => probeOff(() => runCli(sampleTree(), args, { stdin: input }));

/** Runs `tool secret` with input as stdin; resolves with stdout, stderr and what execute threw. */
async function secretWith(input: Readable, signal?: AbortSignal, failWrite?: (text: string) => boolean): Promise<{ stdout: string; stderr: string; thrown: unknown }> {
	let out = "";
	let err = "";
	const thrown = await execute(sampleTree(), ["secret"], {
		stdin: input,
		stdout: { write: (t: string) => (out += t) },
		stderr: {
			write: (t: string) => {
				if (failWrite?.(t)) throw new Error("EIO: stderr gone");
				err += t;
			},
		},
		logger: createLogger(SAMPLE_ID, { writer: () => {} }),
		...(signal === undefined ? {} : { signal }),
	}).then(
		() => undefined,
		(caught: unknown) => caught,
	);
	return { stdout: out, stderr: err, thrown };
}

/** A stream that looks like a terminal to readSecret and records the raw mode it was put in. */
function fakeTerminal(): PassThrough & { isTTY: true; modes: boolean[]; setRawMode(on: boolean): unknown } {
	const modes: boolean[] = [];
	return Object.assign(new PassThrough(), {
		isTTY: true as const,
		modes,
		setRawMode(on: boolean) {
			modes.push(on);
			return this;
		},
	});
}

export function cases({ describe, test, expect }: Suite): void {
	describe("scope", () => {
		test("the action sees its command, options and path; stderr is the run's", async () => {
			const r = await run(["where", "x", "--limit", "3"]);
			expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, '{"changed":true,"limit":3,"path":"tool where"}\n', "note\n"]);
			expect(commandRun(expect, r.lines).command).toBe("where");
			const plain = await run(["where"]);
			expect([plain.exitCode, plain.stdout]).toEqual([0, '{"changed":false,"limit":20,"path":"tool where"}\n']);
		});

		test("the use line names the command by its path and arguments", async () => {
			const r = await run(["where", "--help"]);
			expect(r.exitCode).toBe(0);
			expect(r.stderr).toContain("tool where [thing]");
			expect((await run(["--help"])).stderr).toContain("\n  where ");
		});

		test("outside a run: output throws, the rest fall back to the process", () => {
			expect(() => output()).toThrow("outside a command's action");
			expect(commandPath()).toBe("");
			expect(stdin()).toBe(process.stdin);
			expect(abortSignal().aborted).toBe(false);
			expect(typeof stderr().write).toBe("function");
		});
	});

	describe("readSecret piped", () => {
		test("reads the first line without a prompt; no newline ends at the end of input; nothing is usage", async () => {
			const r = await run(["secret"], "hunter2\nsecond line\n");
			expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, '{"secret":"hunter2"}\n', ""]);
			expect((await run(["secret"], "no newline")).stdout).toBe('{"secret":"no newline"}\n');
			const empty = await run(["secret"]);
			expect([empty.exitCode, empty.stdout, envelopeOf(expect, empty.stderr).class]).toEqual([2, "", "usage"]);
		});

		test("an empty first line is an empty secret, not a missing one", async () => {
			expect((await run(["secret"], "\nrest\n")).stdout).toBe('{"secret":""}\n');
		});

		test("leaves what follows the line unread, across chunks", async () => {
			const input = Readable.from([Buffer.from("hun"), Buffer.from("ter2\nre"), Buffer.from("st\n")], { objectMode: false });
			const r = await secretWith(input);
			expect([r.thrown, r.stdout, r.stderr]).toEqual([undefined, '{"secret":"hunter2"}\n', ""]);
			expect(await text(input)).toBe("rest\n");
		});

		test("an abort ends a reader that waits for input", async () => {
			for (const input of [new PassThrough(), new Readable({ read() {} })]) {
				const controller = new AbortController();
				setTimeout(() => controller.abort(), 20);
				const r = await secretWith(input, controller.signal);
				expect(classOf(r.thrown)).toBe("cancelled");
				expect(r.stdout).toBe("");
			}
		});

		test("an aborted signal leaves the input unread", async () => {
			const controller = new AbortController();
			controller.abort();
			const input = Readable.from([Buffer.from("hunter2\n")], { objectMode: false });
			const r = await secretWith(input, controller.signal);
			expect(classOf(r.thrown)).toBe("cancelled");
			expect(await text(input)).toBe("hunter2\n");
		});
	});

	describe("readSecret on a terminal", () => {
		test("prompts on stderr, raw mode on for the read and off after, a newline once Enter is pressed", async () => {
			const term = fakeTerminal();
			const done = secretWith(term);
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(term.modes).toEqual([true]);
			term.write("hunter2\r");
			const r = await done;
			expect([r.thrown, r.stdout, r.stderr, term.modes]).toEqual([undefined, '{"secret":"hunter2"}\n', "Key: \n", [true, false]]);
		});

		test("Backspace removes a character, Ctrl+U the line; control characters are dropped", async () => {
			const term = fakeTerminal();
			const done = secretWith(term);
			await new Promise((resolve) => setTimeout(resolve, 10));
			term.write("wrong\u0015hé\u007fe\u001b\tllo\b!\n");
			expect((await done).stdout).toBe('{"secret":"hell!"}\n');
		});

		test("Ctrl+D on an empty line and the end of input are usage; raw mode goes off", async () => {
			const term = fakeTerminal();
			const done = secretWith(term);
			await new Promise((resolve) => setTimeout(resolve, 10));
			term.write("\u0004");
			const r = await done;
			expect([classOf(r.thrown), term.modes]).toEqual(["usage", [true, false]]);
			const ended = fakeTerminal();
			const endedRun = secretWith(ended);
			await new Promise((resolve) => setTimeout(resolve, 10));
			ended.end();
			expect(classOf((await endedRun).thrown)).toBe("usage");
		});

		test("a prompt that cannot be written fails before raw mode; a lost newline after the read is ignored", async () => {
			const term = fakeTerminal();
			const r = await secretWith(term, undefined, (t) => t === "Key: ");
			expect([classOf(r.thrown), r.stdout, term.modes]).toEqual(["internal", "", []]);
			const second = fakeTerminal();
			const done = secretWith(second, undefined, (t) => t === "\n");
			await new Promise((resolve) => setTimeout(resolve, 10));
			second.write("hunter2\r");
			const ok = await done;
			expect([ok.thrown, ok.stdout, second.modes, second.listenerCount("data")]).toEqual([undefined, '{"secret":"hunter2"}\n', [true, false], 0]);
		});

		test("an abort at the prompt ends the read and puts the terminal back", async () => {
			const term = fakeTerminal();
			const controller = new AbortController();
			const done = secretWith(term, controller.signal);
			await new Promise((resolve) => setTimeout(resolve, 10));
			term.write("hunt");
			controller.abort();
			const r = await done;
			expect([classOf(r.thrown), r.stdout, term.modes]).toEqual(["cancelled", "", [true, false]]);
		});
	});
}
