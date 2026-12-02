import { chmod, readdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { rejection, withTempDir } from "../../test/helpers.ts";
import type { Suite } from "../../test/suite.ts";
import { writeFileAtomic } from "./atomicfile.ts";

const root = process.getuid?.() === 0;

export function cases({ describe, test, expect }: Suite): void {
	describe("writeFileAtomic", () => {
		test("creates the directory, sets the modes and replaces the file", async () => {
			await withTempDir(async (dir) => {
				const path = join(dir, "cfg", "secrets.enc");
				await writeFileAtomic(path, "one", 0o600);
				expect(await readFile(path, "utf8")).toBe("one");
				expect((await stat(path)).mode & 0o777).toBe(0o600);
				expect((await stat(dirname(path))).mode & 0o777).toBe(0o700);

				await writeFileAtomic(path, new TextEncoder().encode("two"), 0o644);
				expect(await readFile(path, "utf8")).toBe("two");
				expect((await stat(path)).mode & 0o777).toBe(0o644);
				expect(await readdir(dirname(path))).toEqual(["secrets.enc"]);
			});
		});

		test.skipIf(root)("leaves the target and no temp file on failure [missing: a user other than root]", async () => {
			await withTempDir(async (dir) => {
				const path = join(dir, "state.json");
				await writeFileAtomic(path, "keep", 0o600);
				await chmod(dir, 0o500);
				try {
					const reason = await rejection(writeFileAtomic(path, "new", 0o600));
					expect((reason as NodeJS.ErrnoException).code).toBe("EACCES");
					expect(await readFile(path, "utf8")).toBe("keep");
					expect(await readdir(dir)).toEqual(["state.json"]);
				} finally {
					await chmod(dir, 0o700);
				}
			});
		});

		test("a rename that fails removes the temp file", async () => {
			await withTempDir(async (dir) => {
				const path = join(dir, "taken");
				await writeFileAtomic(join(path, "inside"), "x", 0o600);
				const reason = await rejection(writeFileAtomic(path, "new", 0o600));
				expect((reason as NodeJS.ErrnoException).code).toBe("EISDIR");
				expect(await readdir(dir)).toEqual(["taken"]);
			});
		});
	});
}
