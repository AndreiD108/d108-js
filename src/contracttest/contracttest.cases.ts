// The outcomes where logcheck never starts. Those with a run are in test/integration.
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withEnv, withTempDir } from "../../test/helpers.ts";
import type { Suite } from "../../test/suite.ts";
import { checkLines, findLogcheck, LOGCHECK_INSTALL } from "./contracttest.ts";

export function cases({ describe, test, expect }: Suite): void {
	describe("contracttest", () => {
		test("with no logcheck on PATH, findLogcheck is undefined and checkLines throws with the install command", async () => {
			await withTempDir(async (dir) => {
				writeFileSync(join(dir, "logcheck"), "not executable", { mode: 0o600 });
				withEnv({ PATH: `${dir}:${join(dir, "absent")}:` }, () => {
					expect(findLogcheck()).toBeUndefined();
					expect(() => checkLines(["{}\n"])).toThrow(LOGCHECK_INSTALL);
				});
				withEnv({ PATH: undefined }, () => expect(findLogcheck()).toBeUndefined());
			});
		});

		test("findLogcheck gives the first executable file named logcheck on PATH", async () => {
			await withTempDir(async (dir) => {
				const bin = join(dir, "bin", "logcheck");
				writeFileSync(join(dir, "logcheck"), "", { mode: 0o600 });
				mkdirSync(join(dir, "bin"));
				writeFileSync(bin, "#!/bin/sh\n");
				chmodSync(bin, 0o700);
				mkdirSync(join(dir, "folder", "logcheck"), { recursive: true });
				withEnv({ PATH: `${dir}:${join(dir, "folder")}:${join(dir, "bin")}` }, () => expect(findLogcheck()).toBe(bin));
			});
		});

		test("a line with no newline at its end throws before any run, and names the line", async () => {
			await withTempDir(async (dir) => {
				const bin = join(dir, "logcheck");
				writeFileSync(bin, `#!/bin/sh\n: > ${join(dir, "ran")}\n`);
				chmodSync(bin, 0o700);
				withEnv({ PATH: dir }, () => {
					expect(() => checkLines(["{}\n", '{"body":"cut'])).toThrow('line 2 does not end in a newline: "{\\"body\\":\\"cut"');
					expect(() => checkLines([""])).toThrow("line 1 does not end in a newline");
				});
				expect(existsSync(join(dir, "ran"))).toBe(false);
			});
		});
	});
}
