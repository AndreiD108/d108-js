// checkLines with a logcheck that is a shell script on a PATH of its own, then with the real one.
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkLines, findLogcheck } from "../../src/contracttest/contracttest.ts";
import { withEnv, withTempDir } from "../helpers.ts";
import { capture } from "../logs.ts";
import type { Suite } from "../suite.ts";

/** Runs checkLines with a logcheck that is the given shell script; returns the message of what it threw, or undefined. */
async function check(script: string, lines: string[]): Promise<string | undefined> {
	let message: string | undefined;
	await withTempDir(async (dir) => {
		const bin = join(dir, "logcheck");
		writeFileSync(bin, `#!/bin/sh\n${script}\n`);
		chmodSync(bin, 0o700);
		withEnv({ PATH: dir }, () => {
			try {
				checkLines(lines);
			} catch (thrown) {
				message = (thrown as Error).message;
			}
		});
	});
	return message;
}

export function cases({ describe, test, expect }: Suite): void {
	describe("contracttest with a run", () => {
		test("exit 0 passes", async () => {
			expect(await check("exit 0", ["{}\n"])).toBeUndefined();
		});

		test("exit 1 throws, and logcheck's report is in the message", async () => {
			expect(await check("echo '2: schema: missing body'; echo 'on stderr' >&2; exit 1", ["{}\n", "{}\n"])).toBe("logcheck over 2 lines: exit 1\n2: schema: missing body\non stderr\n");
		});

		test("exit 2 throws", async () => {
			expect(await check("exit 2", ["{}\n"])).toBe("logcheck over 1 lines: exit 2\n");
		});

		test("a logcheck killed by a signal throws and names the signal", async () => {
			expect(await check("kill -9 $$", ["{}\n"])).toBe("logcheck over 1 lines: killed by SIGKILL\n");
		});

		test("logcheck runs once, over the lines joined in order", async () => {
			await withTempDir(async (out) => {
				const seen = join(out, "seen");
				expect(await check(`echo run >> ${join(out, "runs")}; /bin/cat "$1" > ${seen}`, ["a\n", "b\n"])).toBeUndefined();
				expect(readFileSync(seen, "utf8")).toBe("a\nb\n");
				expect(readFileSync(join(out, "runs"), "utf8")).toBe("run\n");
			});
		});

		test.skipIf(findLogcheck() === undefined)("the real logcheck passes a logger's lines and names the line that fails [missing: logcheck]", () => {
			const { log, lines } = capture();
			log.info("one");
			log.info("two");
			checkLines(lines);
			const bad = [lines[0] as string, '{"body":"no fixed keys"}\n', lines[1] as string];
			expect(() => checkLines(bad)).toThrow(/^logcheck over 3 lines: exit 1\n2: /);
		});
	});
}
