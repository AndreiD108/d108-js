// Checks log lines against the d108 contract in a test. It runs the logcheck binary of the
// private contract repo, found on PATH. A test that must pass on a machine without the binary
// skips itself:
//
//	test.skipIf(findLogcheck() === undefined)("lines pass the contract [missing: logcheck]", () => {
//		checkLines(lines);
//	});
import { spawnSync } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

/** The command that puts logcheck on PATH. */
export const LOGCHECK_INSTALL = "GOPRIVATE=github.com/AndreiD108/* go install github.com/AndreiD108/d108/logcheck/cmd/logcheck@v0.1.0";

const RUN_TIMEOUT_MS = 60_000;

/** The path of the logcheck binary on PATH, or undefined when there is none. */
export function findLogcheck(): string | undefined {
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (dir === "") continue;
		const path = join(dir, "logcheck");
		try {
			if (!statSync(path).isFile()) continue;
			accessSync(path, constants.X_OK);
			return path;
		} catch {
			// Not in this folder.
		}
	}
	return undefined;
}

/**
 * Runs logcheck once over the lines, each ending in a newline, and throws with its report when
 * it does not exit 0. Line numbers in the report count from 1 in the order of lines. It also
 * throws when logcheck is not on PATH: the caller skips its test with findLogcheck.
 */
export function checkLines(lines: readonly string[]): void {
	lines.forEach((line, at) => {
		if (!line.endsWith("\n")) throw new Error(`checkLines: line ${at + 1} does not end in a newline: ${JSON.stringify(line.slice(0, 80))}`);
	});
	const bin = findLogcheck();
	if (bin === undefined) {
		throw new Error(`checkLines: logcheck is not on PATH. Install it: ${LOGCHECK_INSTALL}\nTo skip the test on a machine without it: test.skipIf(findLogcheck() === undefined)("<name> [missing: logcheck]", ...)`);
	}
	const dir = mkdtempSync(join(tmpdir(), "d108-logcheck-"));
	try {
		const path = join(dir, "lines.jsonl");
		writeFileSync(path, lines.join(""), { mode: 0o600 });
		const run = spawnSync(bin, [path], { encoding: "utf8", timeout: RUN_TIMEOUT_MS });
		if (run.status === 0) return;
		const how = run.error !== undefined ? run.error.message : run.signal !== null ? `killed by ${run.signal}` : `exit ${run.status}`;
		throw new Error(`logcheck over ${lines.length} lines: ${how}\n${run.stdout ?? ""}${run.stderr ?? ""}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
