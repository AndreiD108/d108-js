// The sample tree as a tool runs it: under run in a child process, on this lane's runtime and as a
// compiled Bun binary. Exit codes, stdout, the envelope on stderr, every run's lines through
// logcheck; the secret prompt on a pseudo-terminal; doctor's probe against real sockets.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "../../src/clitest/clitest.ts";
import { checkLines, findLogcheck } from "../../src/contracttest/contracttest.ts";
import { dial } from "../../src/doctor/agentprobe.ts";
import { codeOf } from "../../src/failure/failure.ts";
import { testEnv } from "../../src/paths/paths.ts";
import { compileWithBun, onPath } from "../children.ts";
import { SAMPLE_ID, sampleTree } from "../clitree.ts";
import { rejection, withTempDir } from "../helpers.ts";
import { NO_LOG_ENV, type Parsed, parse } from "../logs.ts";
import { closedEndpoint } from "../otel.ts";
import type { Suite } from "../suite.ts";

const CHILD = fileURLToPath(new URL("./cli-child.ts", import.meta.url));
const PTY_DRIVER = fileURLToPath(new URL("./cli-pty-driver.ts", import.meta.url));
const PREFIX = "CLI_TEST";
const CHILD_DEADLINE_MS = 25_000;
const BIG_BYTES = 4 * 1024 * 1024;

type Exit = { code: number | null; stdout: string; stderr: string; lines: Parsed[] };

function childEnv(dir: string): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...process.env };
	for (const name of Object.keys(env)) {
		if (name.endsWith("LOG_LEVEL") || name.endsWith("LOG_OUTPUT") || name.startsWith("OTEL_")) delete env[name];
	}
	for (const name of [...Object.keys(NO_LOG_ENV), "TRACEPARENT", "TRACESTATE"]) delete env[name];
	return { ...env, ...testEnv(PREFIX, dir), LOG_OUTPUT: "file" };
}

function readLines(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const file of readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort()) {
		for (const line of readFileSync(join(dir, file), "utf8").split("\n")) if (line !== "") out.push(`${line}\n`);
	}
	return out;
}

/** Runs cmd with args in a fresh folder set; sends SIGINT once stderr says "waiting". */
function runChild(cmd: readonly string[], args: readonly string[]): Promise<Exit> {
	let result: Exit | undefined;
	return withTempDir(async (dir) => {
		const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
			const child = spawn(cmd[0] as string, [...cmd.slice(1), ...args], { env: childEnv(dir), stdio: ["ignore", "pipe", "pipe"] });
			const out: Buffer[] = [];
			let err = "";
			child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
			child.stderr.on("data", (chunk: Buffer) => {
				err += chunk.toString();
				if (err === "waiting\n") child.kill("SIGINT");
			});
			const deadline = setTimeout(() => child.kill("SIGKILL"), CHILD_DEADLINE_MS);
			child.on("error", reject);
			child.on("close", (exit) => {
				clearTimeout(deadline);
				resolve({ code: exit, stdout: Buffer.concat(out).toString(), stderr: err });
			});
		});
		const raw = readLines(join(dir, "logs"));
		if (raw.length > 0) checkLines(raw);
		result = { code, stdout, stderr, lines: raw.map(parse) };
	}).then(() => result as Exit);
}

function envelope(stderr: string): Parsed {
	if (!stderr.endsWith("\n") || stderr.indexOf("\n") !== stderr.length - 1) throw new Error(`stderr is not one line: ${JSON.stringify(stderr)}`);
	return JSON.parse(stderr) as Parsed;
}

const events = (lines: Parsed[]) => lines.map((l) => l.event_name).filter((e) => e !== undefined);
const stop = (lines: Parsed[]) => lines.find((l) => l.event_name === "process.stop") ?? {};

/** The checks every runner passes: one call per behaviour a tool's main must show. */
async function checkRunner(expect: Suite["expect"], cmd: readonly string[]): Promise<void> {
	const ok = await runChild(cmd, ["messages", "search", "deploy", "--format", "jsonl"]);
	expect([ok.code, ok.stderr, ok.stdout]).toEqual([0, "", '{"channel":"general","text":"deploy one"}\n{"channel":"ops","text":"deploy two"}\n']);
	expect(events(ok.lines)).toEqual(["process.start", "command.run", "process.stop"]);

	const failed = await runChild(cmd, ["fail", "remote"]);
	expect([failed.code, failed.stdout, envelope(failed.stderr)]).toEqual([
		codeOf("remote"),
		"",
		{ class: "remote", message: "it failed", next_step: "try again", details: { code: 42, command: "fail" } },
	]);
	expect([stop(failed.lines).reason, stop(failed.lines).exit_code]).toEqual(["error", codeOf("remote")]);

	const usage = await runChild(cmd, ["messages", "search"]);
	expect([usage.code, usage.stdout, envelope(usage.stderr).class]).toEqual([2, "", "usage"]);

	const help = await runChild(cmd, ["messages", "search", "--help"]);
	expect([help.code, help.stdout]).toEqual([0, ""]);
	expect(help.stderr).toContain("Usage:\n  cli-test messages search <query> [flags]\n");

	const held = await runChild(cmd, ["hold"]);
	expect(held.code).toBe(130);
	expect(held.stderr.startsWith("waiting\n")).toBe(true);
	expect(envelope(held.stderr.slice("waiting\n".length)).class).toBe("cancelled");
	expect([stop(held.lines).reason, stop(held.lines).signal]).toEqual(["signal", "SIGINT"]);

	const big = await runChild(cmd, ["big"]);
	expect([big.code, big.stdout.length, big.stderr]).toEqual([0, BIG_BYTES, ""]);
}

type Terminal = { atPrompt: string; afterRead?: string; exitCode: number; screen: string };

/** Runs `<cmd> <leaf>` on a pseudo-terminal through the Bun driver, typing keys. */
function onTerminal(bun: string, cmd: readonly string[], leaf: string, keys: "enter" | "ctrlc"): Promise<Terminal> {
	let result: Terminal | undefined;
	return withTempDir(async (dir) => {
		const driver = spawnSync(bun, [PTY_DRIVER, keys, ...cmd, leaf], { env: childEnv(dir), encoding: "utf8", timeout: CHILD_DEADLINE_MS });
		if (driver.status !== 0) throw new Error(`the pty driver failed: ${driver.stderr}`);
		result = JSON.parse(driver.stdout);
		checkLines(readLines(join(dir, "logs")));
	}).then(() => result as Terminal);
}

export function cases({ describe, test, expect }: Suite): void {
	const noLogcheck = findLogcheck() === undefined;
	const bun = process.versions.bun === undefined ? onPath("bun") : process.execPath;
	const noStty = onPath("stty") === undefined || process.platform !== "linux";
	const here = [process.execPath, CHILD];

	describe("a tool's main under run", () => {
		test.skipIf(noLogcheck)(
			"on this runtime: results, envelopes, exit codes, SIGINT, a large result [missing: logcheck on PATH]",
			async () => {
				await checkRunner(expect, here);
			},
			60_000,
		);

		test.skipIf(noLogcheck || bun === undefined)(
			"as a compiled binary: the same [missing: logcheck or bun on PATH]",
			async () => {
				await withTempDir(async (dir) => {
					await checkRunner(expect, [compileWithBun(CHILD, join(dir, "cli-child"))]);
				});
			},
			90_000,
		);
	});

	describe("the secret prompt on a terminal", () => {
		const skip = noLogcheck || bun === undefined || noStty;
		const missing = "[missing: logcheck, bun or stty on PATH, or not Linux]";

		test.skipIf(skip)(
			`echo is off at the prompt and on after the read, Ctrl+C a signal again; the secret is not shown ${missing}`,
			async () => {
				const r = await onTerminal(bun as string, here, "secret-hold", "enter");
				expect([r.atPrompt, r.afterRead, r.exitCode]).toEqual(["off", "on", 130]);
				expect(r.screen.startsWith('Key: \r\n{"secret":"hunter2"}\r\n')).toBe(true);
			},
			30_000,
		);

		test.skipIf(skip)(
			`Ctrl+C at the prompt is the run's SIGINT: exit 130 and the cancelled envelope ${missing}`,
			async () => {
				const r = await onTerminal(bun as string, here, "secret", "ctrlc");
				expect([r.atPrompt, r.exitCode]).toEqual(["off", 130]);
				expect(r.screen.startsWith('Key: \r\n{"class":"cancelled"')).toBe(true);
			},
			30_000,
		);
	});

	describe("the sample tree's lines", () => {
		test.skipIf(noLogcheck)("every case's lines pass logcheck [missing: logcheck on PATH]", async () => {
			const argLists = [["messages", "search", "x"], ["fail", "auth"], ["plainerr"], ["boom"], ["messages", "search"], ["hook", "plain"], ["need"], ["twice"]];
			for (const args of argLists) {
				const r = await runCli(sampleTree(SAMPLE_ID), args);
				expect([args, r.raw.length > 0]).toEqual([args, true]);
				checkLines(r.raw);
			}
		});
	});

	describe("doctor's probe", () => {
		test("a listening port is reachable; a closed one is refused at once", async () => {
			const server = createServer((socket) => socket.destroy());
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
			try {
				const { port } = server.address() as { port: number };
				expect(await dial("127.0.0.1", port, 1000)).toBeUndefined();
			} finally {
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
			const closed = Number(new URL(await closedEndpoint()).port);
			const started = performance.now();
			expect(await rejection(dial("127.0.0.1", closed, 1000))).toBeInstanceOf(Error);
			expect(performance.now() - started).toBeLessThanOrEqual(900);
		});
	});
}
