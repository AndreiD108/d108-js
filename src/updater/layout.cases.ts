import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { rejection, withTempDir } from "../../test/helpers.ts";
import { Failure } from "../failure/failure.ts";
import type { Suite } from "../../test/suite.ts";
import { APP, installApp } from "../../test/updater.ts";
import { cleanDownloads, layoutOf, prune, readHistory, runningTag, withLock } from "./layout.ts";

export function cases({ describe, test, expect }: Suite): void {
	describe("updater folder", () => {
		test("the running version is the real folder of a symlinked executable", async () => {
			await withTempDir(async (dir) => {
				await installApp(dir, ["v1.0.0", "v1.1.0"], "v1.1.0", "v1.0.0");
				expect(runningTag(layoutOf(dir), join(dir, "current", APP))).toBe("v1.1.0");
				expect(runningTag(layoutOf(dir), join(dir, "versions", "v1.0.0", APP))).toBe("v1.0.0");
				expect(runningTag(layoutOf(dir), join(dir, "versions"))).toBeUndefined();
			});
		});

		test("prune keeps current, the newest older one and the running ones; removes the rest", async () => {
			await withTempDir(async (dir) => {
				await installApp(dir, ["v1.0.0", "v1.1.0", "v1.2.0", "v1.3.0", "v2.0.0"], "v1.3.0");
				expect((await prune(layoutOf(dir), ["v1.0.0"])).sort()).toEqual(["v1.1.0", "v2.0.0"]);
				expect((await readdir(join(dir, "versions"))).sort()).toEqual(["v1.0.0", "v1.2.0", "v1.3.0"]);
			});
		});

		test("prune keeps a version a live process marked, and drops a dead process's mark", async () => {
			await withTempDir(async (dir) => {
				await installApp(dir, ["v1.0.0", "v1.1.0", "v1.2.0"], "v1.2.0");
				await mkdir(join(dir, "running"));
				await writeFile(join(dir, "running", String(process.pid)), "v1.0.0\n");
				await writeFile(join(dir, "running", "2147483646"), "v1.1.0\n");
				expect(await prune(layoutOf(dir), [])).toEqual([]);
				expect(await readdir(join(dir, "running"))).toEqual([String(process.pid)]);
				await writeFile(join(dir, "running", String(process.pid)), "v1.2.0\n");
				expect(await prune(layoutOf(dir), [])).toEqual(["v1.0.0"]);
			});
		});

		test("cleanDownloads removes a dead run's work folder and keeps a live one's", async () => {
			await withTempDir(async (dir) => {
				for (const name of [`${process.pid}-aa`, "2147483646-bb", "junk"]) await mkdir(join(dir, "downloads", name), { recursive: true });
				expect((await cleanDownloads(layoutOf(dir))).sort()).toEqual(["2147483646-bb", "junk"]);
				expect(await readdir(join(dir, "downloads"))).toEqual([`${process.pid}-aa`]);
			});
		});

		test("history skips a line that does not parse", async () => {
			await withTempDir(async (dir) => {
				const good = { time: "2026-12-03T00:00:00.000Z", from: "v1.0.0", to: "v1.1.0", mode: "auto" };
				await writeFile(join(dir, "updates.jsonl"), `${JSON.stringify(good)}\n{bad\n{"time":1}\n`);
				expect(readHistory(layoutOf(dir))).toEqual([good]);
			});
		});

		test("withLock runs one holder at a time and removes the lock after", async () => {
			await withTempDir(async (dir) => {
				const layout = layoutOf(dir);
				const order: string[] = [];
				const hold = (name: string) =>
					withLock(layout, async () => {
						order.push(`${name} in`);
						expect(await readFile(layout.lock, "utf8")).toBe(String(process.pid));
						await new Promise((resolve) => setTimeout(resolve, 80));
						order.push(`${name} out`);
					});
				await Promise.all([hold("a"), hold("b")]);
				expect(order).toEqual(["a in", "a out", "b in", "b out"]);
				expect(await readdir(layout.versions)).toEqual([]);
			});
		});

		test("withLock breaks a dead holder's lock and waits out a live one, then conflict", async () => {
			await withTempDir(async (dir) => {
				const layout = layoutOf(dir);
				await mkdir(layout.versions, { recursive: true });
				await writeFile(layout.lock, "2147483646");
				expect(await withLock(layout, async () => "ran")).toBe("ran");
				await writeFile(layout.lock, String(process.ppid));
				const thrown = await rejection(withLock(layout, async () => "ran", { waitMs: 150 }));
				expect(thrown).toBeInstanceOf(Failure);
				expect((thrown as Failure).class).toBe("conflict");
				expect(await readFile(layout.lock, "utf8")).toBe(String(process.ppid));
			});
		});

		test("a waiter that read a dead holder's pid never removes the lock a second waiter made since", async () => {
			await withTempDir(async (dir) => {
				const layout = layoutOf(dir);
				await mkdir(layout.versions, { recursive: true });
				await writeFile(layout.lock, "2147483646");
				let inside = 0;
				let most = 0;
				let firstIn = () => {};
				const entered = new Promise<void>((resolve) => {
					firstIn = resolve;
				});
				const body = async () => {
					inside++;
					most = Math.max(most, inside);
					firstIn();
					await new Promise((resolve) => setTimeout(resolve, 80));
					inside--;
				};
				let paused = false;
				// The slow waiter reads the dead pid, then sleeps until the other one holds the lock.
				const slow = withLock(layout, body, {
					afterRead: async (holder) => {
						if (paused || holder !== 2147483646) return;
						paused = true;
						await entered;
					},
				});
				const fast = withLock(layout, body, { afterRead: () => (paused ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, 20))) });
				await Promise.all([slow, fast]);
				expect(paused).toBe(true);
				expect(most).toBe(1);
				expect(await readdir(layout.versions)).toEqual([]);
			});
		});

		test("a break guard left by a dead breaker is not broken: conflict names it", async () => {
			await withTempDir(async (dir) => {
				const layout = layoutOf(dir);
				await mkdir(layout.versions, { recursive: true });
				await writeFile(layout.lock, "2147483646");
				await writeFile(`${layout.lock}.break`, "");
				const thrown = await rejection(withLock(layout, async () => "ran", { waitMs: 150 }));
				expect((thrown as Failure).class).toBe("conflict");
				expect((thrown as Failure).nextStep).toContain(".lock.break");
			});
		});
	});
}
