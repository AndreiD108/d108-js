// Runs a tree made with cli in a test: the exit code, stdout, stderr and the log lines of one run.
//
//	const { exitCode, stdout, lines } = await runCli(buildTree(id), ["messages", "search", "--format", "jsonl", "deploy"]);
//
// No lifecycle run is involved: there is no app handle, and nothing aborts unless the test
// passes a signal.
import { Readable } from "node:stream";
import type { CommandUnknownOpts } from "@commander-js/extra-typings";
import { execute } from "../cli/execute.ts";
import { treeOf } from "../cli/tree.ts";
import { exitCode, Failure } from "../failure/failure.ts";
import { createLogger } from "../logging/logging.ts";

export type CliRunOptions = {
	/** What the command reads on stdin; default none (end of input at once). */
	stdin?: string;
	/** Variables set for the run and put back after it; undefined removes one. Two runs must not overlap. */
	env?: Readonly<Record<string, string | undefined>>;
	/** Aborts the run as Ctrl+C under lifecycle's run would. */
	signal?: AbortSignal;
};

export type CliResult = {
	/** The exit code run would use. */
	exitCode: number;
	stdout: string;
	stderr: string;
	/** The run's log lines, at level debug, each decoded. */
	lines: Record<string, unknown>[];
	/** The same lines as written, each with its newline; for checkLines. */
	raw: string[];
};

/** Runs root (from root()) once with args, as execute does with injected streams and a logger that keeps the lines. */
export async function runCli(root: CommandUnknownOpts, args: readonly string[], options: CliRunOptions = {}): Promise<CliResult> {
	const tree = treeOf(root);
	if (tree === undefined) throw new TypeError("runCli: the root must come from root()");
	const raw: string[] = [];
	const log = createLogger(tree.id, { writer: (line) => raw.push(line), level: "debug" });
	let stdout = "";
	let stderr = "";
	const input = options.stdin ?? "";
	const saved = new Map(Object.keys(options.env ?? {}).map((key) => [key, process.env[key]]));
	setEnv(options.env ?? {});
	let code = 0;
	try {
		await execute(root, args, {
			stdin: Readable.from(input === "" ? [] : [Buffer.from(input)], { objectMode: false }),
			stdout: { write: (text: string) => (stdout += text) },
			stderr: { write: (text: string) => (stderr += text) },
			logger: log,
			...(options.signal === undefined ? {} : { signal: options.signal }),
		});
	} catch (thrown) {
		if (!(thrown instanceof Failure)) throw thrown;
		code = exitCode(thrown);
	} finally {
		setEnv(Object.fromEntries(saved));
	}
	return { exitCode: code, stdout, stderr, lines: raw.map((line) => JSON.parse(line) as Record<string, unknown>), raw };
}

function setEnv(vars: Readonly<Record<string, string | undefined>>): void {
	for (const [key, value] of Object.entries(vars)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}
