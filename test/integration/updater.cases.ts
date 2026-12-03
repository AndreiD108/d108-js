// The updater against a local release feed with real tarballs, under a temp install folder:
// one full update in each mode, an interrupted download, a private feed whose token comes from a
// temp secrets store, and the failed unpack steps.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../../src/clitest/clitest.ts";
import { root } from "../../src/cli/cli.ts";
import { checkLines, findLogcheck } from "../../src/contracttest/contracttest.ts";
import { Failure } from "../../src/failure/failure.ts";
import { runInProcess } from "../../src/lifecycletest/lifecycletest.ts";
import { openSecrets } from "../../src/secrets/secrets.ts";
import { createUpdater, type UpdaterOptions, updateCommands } from "../../src/updater/updater.ts";
import { onPath } from "../children.ts";
import { rejection, withEnvAsync } from "../helpers.ts";
import type { Suite } from "../suite.ts";
import { APP, installApp, localAsset, REPO, withUpdaterDir } from "../updater.ts";
import { type LocalFeed, makeRelease, startFeed } from "./updater-feed.ts";

const ID = { name: APP, version: "v1.0.0", instanceId: "01JBX7Q2M9K4T8V6W3R5N1P0ZD", pid: process.pid, prefix: "" };
const noTar = onPath("tar") === undefined;
const noLogcheck = findLogcheck() === undefined;

async function withFeed(feed: LocalFeed, body: (feed: LocalFeed) => Promise<void>): Promise<void> {
	try {
		await body(feed);
	} finally {
		await feed.close();
	}
}

function state(root: string): { current: string; versions: string[]; downloads: string[] } {
	const list = (dir: string) => {
		try {
			return readdirSync(dir).sort();
		} catch {
			return [];
		}
	};
	return { current: readlinkSync(join(root, "current")), versions: list(join(root, "versions")), downloads: list(join(root, "downloads")) };
}

function runs(root: string, tag: string): string {
	return execFileSync(join(root, "versions", tag, APP), { encoding: "utf8" }).trim();
}

function failureOf(thrown: unknown): Failure {
	if (!(thrown instanceof Failure)) throw new Error(`not a Failure: ${String(thrown)}`);
	return thrown;
}

export function cases({ describe, test, expect }: Suite): void {
	describe("updater against a local feed", () => {
		const t = test.skipIf(noTar);

		t("manual: `demo update` installs the latest release beside the running one [missing: tar on PATH]", async () => {
			await withUpdaterDir(async (dir) => {
				const inst = join(dir, "lib");
				const exe = await installApp(inst, ["v1.0.0"], "v1.0.0");
				await withFeed(await startFeed([makeRelease(dir, "v1.1.0")]), async (feed) => {
					const u = createUpdater(ID, { repo: REPO, defaultMode: "manual", root: inst, execPath: exe, api: feed.api });
					const tree = () => {
						const top = root(ID);
						updateCommands(top, () => u);
						return top;
					};
					const r = await runCli(tree(), ["update"]);
					expect(r.stderr).toBe("");
					expect(r.stdout).toBe("installed v1.1.0; it runs from the next start; v1.0.0 runs now\n");
					expect(state(inst)).toEqual({ current: "versions/v1.1.0", versions: ["v1.0.0", "v1.1.0"], downloads: [] });
					expect(runs(inst, "v1.1.0")).toBe("v1.1.0");
					expect((await runCli(tree(), ["update"])).stdout).toBe("v1.1.0 is installed and runs from the next start; v1.0.0 runs now\n");
					expect(u.history().map((h) => [h.from, h.to, h.mode])).toEqual([["v1.0.0", "v1.1.0", "manual"]]);
					const install = r.lines.find((l) => l.event_name === "update.install");
					expect([install?.["update.from"], install?.["update.to"]]).toEqual(["v1.0.0", "v1.1.0"]);
					if (!noLogcheck) checkLines(r.raw);
				});
			});
		});

		t("auto: the check at start installs it; the next start runs it and removes what is not kept [missing: tar on PATH]", async () => {
			await withUpdaterDir(async (dir) => {
				const inst = join(dir, "lib");
				const exe = await installApp(inst, ["v0.8.0", "v0.9.0", "v1.0.0"], "v1.0.0");
				await withFeed(await startFeed([makeRelease(dir, "v1.1.0")]), async (feed) => {
					const opts: UpdaterOptions = { repo: REPO, defaultMode: "auto", root: inst, execPath: exe, api: feed.api };
					const first = await runInProcess(async (app) => {
						createUpdater(ID, { ...opts, wait: async () => app.stop() }).start(app);
						await new Promise((resolve) => app.signal.addEventListener("abort", resolve));
					});
					expect(first.exitCode).toBe(0);
					const firstLines = first.lines.map((l) => JSON.parse(l));
					expect(firstLines.map((l) => l.event_name)).toContain("update.install");
					// v1.0.0 runs: kept with v0.9.0, the newest older one.
					expect(firstLines.find((l) => l.event_name === "update.prune")?.["update.removed"]).toBe("v0.8.0");
					expect(state(inst).current).toBe("versions/v1.1.0");
					if (!noLogcheck) checkLines(first.lines);

					// The next start runs v1.1.0 through the current link; v1.0.0 stays as the way back.
					const second = await runInProcess(async (app) => {
						createUpdater(ID, { ...opts, execPath: join(inst, "current", APP), wait: async () => app.stop() }).start(app);
						await new Promise((resolve) => app.signal.addEventListener("abort", resolve));
					});
					expect(second.exitCode).toBe(0);
					const prune = second.lines.map((l) => JSON.parse(l)).find((l) => l.event_name === "update.prune");
					expect(prune?.["update.removed"]).toBe("v0.9.0");
					expect(state(inst)).toEqual({ current: "versions/v1.1.0", versions: ["v1.0.0", "v1.1.0"], downloads: [] });
					expect(readdirSync(join(inst, "running"))).toEqual([]);
				});
			});
		});

		t("an older version by name is installed; history records the step down [missing: tar on PATH]", async () => {
			await withUpdaterDir(async (dir) => {
				const inst = join(dir, "lib");
				const exe = await installApp(inst, ["v1.0.0"], "v1.0.0");
				await withFeed(await startFeed([makeRelease(dir, "v1.0.0"), makeRelease(dir, "v0.9.0")]), async (feed) => {
					const u = createUpdater(ID, { repo: REPO, defaultMode: "manual", root: inst, execPath: exe, api: feed.api });
					expect((await u.update()).status).toBe("current");
					expect((await u.update({ version: "v0.9.0" })).status).toBe("updated");
					expect(state(inst).current).toBe("versions/v0.9.0");
					expect(runs(inst, "v0.9.0")).toBe("v0.9.0");
					expect(u.history().map((h) => [h.from, h.to])).toEqual([["v1.0.0", "v0.9.0"]]);
				});
			});
		});

		t("a download cut halfway fails at download and leaves no file; a dead run's folder goes at the next check [missing: tar on PATH]", async () => {
			await withUpdaterDir(async (dir) => {
				const inst = join(dir, "lib");
				const exe = await installApp(inst, ["v1.0.0"], "v1.0.0");
				const stale = join(inst, "downloads", "2147483646-0a0b0c");
				mkdirSync(stale, { recursive: true });
				writeFileSync(join(stale, localAsset("v1.1.0")), "half a tarb");
				await withFeed(await startFeed([makeRelease(dir, "v1.1.0")], { cut: localAsset("v1.1.0") }), async (feed) => {
					const top = root(ID);
					updateCommands(top, () => createUpdater(ID, { repo: REPO, defaultMode: "manual", root: inst, execPath: exe, api: feed.api }));
					const r = await runCli(top, ["update"]);
					expect(r.exitCode).toBe(7);
					expect(JSON.parse(r.stderr).details.step).toBe("download");
					const fail = r.lines.find((l) => l.event_name === "update.fail");
					expect([fail?.severity_text, fail?.["update.step"]]).toEqual(["ERROR", "download"]);
					if (!noLogcheck) checkLines(r.raw);
					expect(state(inst)).toEqual({ current: "versions/v1.0.0", versions: ["v1.0.0"], downloads: [] });
				});
			});
		});

		t("a private feed: the token comes from the app's store and never reaches the storage host [missing: tar on PATH]", async () => {
			await withUpdaterDir(async (dir) => {
				const inst = join(dir, "lib");
				const exe = await installApp(inst, ["v1.0.0"], "v1.0.0");
				await withEnvAsync({ DEMO_CONFIG_DIR: join(dir, "config") }, async () => {
					const store = openSecrets(ID, "pp-updatertest");
					await withFeed(await startFeed([makeRelease(dir, "v1.1.0")], { token: "ghp-local-token" }), async (feed) => {
						const opts: UpdaterOptions = { repo: REPO, defaultMode: "manual", root: inst, execPath: exe, api: feed.api, secrets: store };
						const missing = failureOf(await rejection(createUpdater(ID, opts).update()));
						expect([missing.class, missing.details?.step]).toEqual(["not_found", "feed"]);
						expect(missing.nextStep).toContain("github_token");

						await store.save("github_token", "ghp-local-token");
						expect((await createUpdater(ID, opts).update()).status).toBe("updated");
						const api = feed.requests.filter((r) => r.server === "api" && r.auth !== undefined);
						const storage = feed.requests.filter((r) => r.server === "storage");
						expect(api.length).toBeGreaterThanOrEqual(3);
						expect(api.every((r) => r.auth === "Bearer ghp-local-token")).toBe(true);
						expect(storage.length).toBe(2);
						expect(storage.every((r) => r.auth === undefined)).toBe(true);
						expect(runs(inst, "v1.1.0")).toBe("v1.1.0");
					});
				});
			});
		});

		const unpackCases: [string, { binary?: boolean; garbage?: boolean }, string][] = [
			["a tarball without the binary", { binary: false }, "remote"],
			["bytes tar cannot read", { garbage: true }, "internal"],
		];
		for (const [name, options, cls] of unpackCases) {
			t(`${name} fails at unpack; the install is as it was [missing: tar on PATH]`, async () => {
				await withUpdaterDir(async (dir) => {
					const inst = join(dir, "lib");
					const exe = await installApp(inst, ["v1.0.0"], "v1.0.0");
					await withFeed(await startFeed([makeRelease(dir, "v1.1.0", options)]), async (feed) => {
						const u = createUpdater(ID, { repo: REPO, defaultMode: "manual", root: inst, execPath: exe, api: feed.api });
						const f = failureOf(await rejection(u.update()));
						expect([f.class, f.details?.step]).toEqual([cls, "unpack"]);
						expect(state(inst)).toEqual({ current: "versions/v1.0.0", versions: ["v1.0.0"], downloads: [] });
						expect(u.history()).toEqual([]);
					});
				});
			});
		}

		t("two updates at once: the slower one, of an older release, leaves current where the faster one put it [missing: tar on PATH]", async () => {
			await withUpdaterDir(async (dir) => {
				const inst = join(dir, "lib");
				const exe = await installApp(inst, ["v1.0.0"], "v1.0.0");
				let release = () => {};
				const until = new Promise<void>((resolve) => {
					release = resolve;
				});
				const slowFeed = await startFeed([makeRelease(dir, "v1.1.0")], { hold: { name: localAsset("v1.1.0"), until } });
				await withFeed(slowFeed, async (slow) => {
					await withFeed(await startFeed([makeRelease(dir, "v1.2.0")]), async (fast) => {
						const opts = { repo: REPO, defaultMode: "manual", root: inst, execPath: exe } as const;
						const older = createUpdater(ID, { ...opts, api: slow.api }).update();
						while (!slow.requests.some((r) => r.server === "storage")) await new Promise((resolve) => setTimeout(resolve, 10));
						expect((await createUpdater(ID, { ...opts, api: fast.api }).update()).status).toBe("updated");
						release();
						expect(await older).toEqual({ status: "pending", running: "v1.0.0", release: "v1.1.0", installed: "v1.2.0" });
						expect(state(inst)).toEqual({ current: "versions/v1.2.0", versions: ["v1.0.0", "v1.2.0"], downloads: [] });
						expect(createUpdater(ID, opts).history().map((h) => h.to)).toEqual(["v1.2.0"]);
					});
				});
			});
		});

		test.skipIf(noTar || process.getuid?.() === 0)("a failed switch leaves the running version whole; a rerun completes it [missing: tar on PATH, a non-root user]", async () => {
			await withUpdaterDir(async (dir) => {
				const inst = join(dir, "lib");
				const exe = await installApp(inst, ["v1.0.0"], "v1.0.0");
				mkdirSync(join(inst, "downloads"));
				await withFeed(await startFeed([makeRelease(dir, "v1.1.0")]), async (feed) => {
					const top = root(ID);
					const u = createUpdater(ID, { repo: REPO, defaultMode: "manual", root: inst, execPath: exe, api: feed.api });
					updateCommands(top, () => u);
					// The current link's folder refuses the new link; versions/ and downloads/ stay writable.
					chmodSync(inst, 0o500);
					let r: Awaited<ReturnType<typeof runCli>>;
					try {
						r = await runCli(top, ["update"]);
					} finally {
						chmodSync(inst, 0o700);
					}
					expect(r.exitCode).toBe(4);
					expect(JSON.parse(r.stderr).details.step).toBe("switch");
					const fail = r.lines.find((l) => l.event_name === "update.fail");
					expect([fail?.severity_text, fail?.["update.step"]]).toEqual(["ERROR", "switch"]);
					expect(readlinkSync(join(inst, "current"))).toBe("versions/v1.0.0");
					expect(execFileSync(join(inst, "current", APP), { encoding: "utf8" }).trim()).toBe("v1.0.0");
					expect(u.history()).toEqual([]);
					expect(readdirSync(inst).filter((n) => n.startsWith("current.")).length).toBe(0);

					expect((await u.update()).status).toBe("updated");
					expect(state(inst).current).toBe("versions/v1.1.0");
					expect(runs(inst, "v1.1.0")).toBe("v1.1.0");
					expect(u.history().map((h) => h.to)).toEqual(["v1.1.0"]);
				});
			});
		});
	});
}
