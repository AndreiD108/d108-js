import type { Suite } from "../../test/suite.ts";
import { resolveVersion, versionFromGitStatus, versionSource } from "./version.ts";

const HEAD = "# branch.oid abc1234567890abc1234567890abc1234567890a\n# branch.head main\n";

export function cases({ describe, test, expect }: Suite): void {
	describe("version resolution", () => {
		test("a dirty tree is the short revision with -dirty", () => {
			expect(versionFromGitStatus(`${HEAD}1 .M N... 100644 100644 100644 1111111 2222222 src/main.ts\n`)).toBe("abc1234-dirty");
		});

		test("an untracked file makes the tree dirty", () => {
			expect(versionFromGitStatus(`${HEAD}? notes.txt\n`)).toBe("abc1234-dirty");
		});

		test("a clean tree is the short revision", () => {
			expect(versionFromGitStatus(HEAD)).toBe("abc1234");
		});

		test("no checkout, or one with no commit, is dev", () => {
			expect(versionFromGitStatus(undefined)).toBe("dev");
			expect(versionFromGitStatus("# branch.oid (initial)\n# branch.head main\n? a.txt\n")).toBe("dev");
			expect(versionFromGitStatus("")).toBe("dev");
		});

		test("the build's stamp wins and git is not asked", () => {
			let asked = false;
			const version = resolveVersion({
				stamp: "1.4.2",
				gitStatus: () => {
					asked = true;
					return HEAD;
				},
			});
			expect(version).toBe("1.4.2");
			expect(asked).toBe(false);
		});

		test("without a stamp the checkout is read", () => {
			expect(resolveVersion({ stamp: "", gitStatus: () => HEAD })).toBe("abc1234");
		});

		test("a stamp shaped like a revision is still the build's", () => {
			expect(versionSource("abc1234", "abc1234")).toBe("build");
			expect(versionSource("abc1234-dirty", "abc1234-dirty")).toBe("build");
			expect(versionSource("abc1234", "")).toBe("git checkout");
		});
	});
}
