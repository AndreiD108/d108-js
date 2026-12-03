import { mkdir, readdir, readlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { capture, parse } from "../../test/logs.ts";
import { rejection, withEnv } from "../../test/helpers.ts";
import type { Suite } from "../../test/suite.ts";
import { APP, dropUpdateSection, installApp, localAsset, REPO, sha256, withUpdaterDir } from "../../test/updater.ts";
import { loadConfig } from "../config/config.ts";
import { addSection, buildReport } from "../doctor/doctor.ts";
import { Failure } from "../failure/failure.ts";
import { runInProcess } from "../lifecycletest/lifecycletest.ts";
import { withLogger } from "../logging/logging.ts";
import { assetName } from "./feed.ts";
import { createUpdater, type Outcome, type Updater, type UpdaterOptions, updateSettings } from "./updater.ts";

const API = "https://api.test";
const STORAGE = "https://storage.test";
const ID = { name: APP, version: "v1.0.0" };

type Rel = { tag: string; assets: Record<string, Uint8Array | string> };
type Seen = { url: string; auth: string | null };

// A fetch that answers the two release routes from releases, redirects each asset to another
// host, and records every request. answer replaces the answer to the release route.
function fakeFetch(releases: Rel[], seen: Seen[] = [], answer?: () => Response): typeof fetch {
	const byTag = new Map(releases.map((r) => [r.tag, r]));
	const json = (r: Rel) =>
		Response.json({
			tag_name: r.tag,
			assets: Object.entries(r.assets).map(([name, body]) => ({
				name,
				url: `${API}/repos/${REPO}/releases/assets/${r.tag}/${name}`,
				size: typeof body === "string" ? new TextEncoder().encode(body).byteLength : body.byteLength,
			})),
		});
	return (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		seen.push({ url, auth: new Headers(init?.headers).get("authorization") });
		const prefix = `${API}/repos/${REPO}/releases/`;
		if (url.startsWith(`${prefix}assets/`)) {
			return new Response(null, { status: 302, headers: { location: url.replace(`${prefix}assets`, STORAGE) } });
		}
		if (url.startsWith(`${STORAGE}/`)) {
			const [tag, name] = url.slice(STORAGE.length + 1).split("/");
			const body = byTag.get(tag ?? "")?.assets[name ?? ""];
			return body === undefined ? new Response("no", { status: 404 }) : new Response(body);
		}
		if (answer !== undefined) return answer();
		if (url === `${prefix}latest`) {
			const latest = releases[0];
			return latest === undefined ? new Response("{}", { status: 404 }) : json(latest);
		}
		const tagged = byTag.get(decodeURIComponent(url.slice(`${prefix}tags/`.length)));
		return tagged === undefined ? new Response("{}", { status: 404 }) : json(tagged);
	}) as typeof fetch;
}

function options(root: string, execPath: string, fetchFn: typeof fetch, more: Partial<UpdaterOptions> = {}): UpdaterOptions {
	return { repo: REPO, defaultMode: "manual", root, execPath, api: API, fetch: fetchFn, ...more };
}

// A release whose tarball is not a tarball; its SHA256SUMS line matches unless sums is given.
function release(tag: string, sums?: string): Rel {
	const tarball = `tarball of ${tag}`;
	const name = localAsset(tag);
	return { tag, assets: { [name]: tarball, SHA256SUMS: sums ?? `${sha256(tarball)}  ${name}\n${"0".repeat(64)}  install.sh\n` } };
}

async function snapshot(root: string): Promise<{ current: string; versions: string[]; downloads: string[] }> {
	const list = async (dir: string) => (await readdir(dir).catch(() => [] as string[])).sort();
	return { current: await readlink(join(root, "current")), versions: await list(join(root, "versions")), downloads: await list(join(root, "downloads")) };
}

function failureOf(thrown: unknown): Failure {
	if (!(thrown instanceof Failure)) throw new Error(`not a Failure: ${String(thrown)}`);
	return thrown;
}

export function cases({ describe, test, expect }: Suite): void {
	describe("updater check", () => {
		const table: [string, string, string, Outcome["status"]][] = [
			["v1.0.0", "v1.0.0", "v1.1.0", "available"],
			["v1.0.0", "v1.0.0", "v1.0.0", "current"],
			["v1.0.0", "v1.0.0", "v0.9.0", "current"],
			["v1.0.0", "v1.1.0", "v1.1.0", "pending"],
			["v1.0.0", "v1.1.0", "v1.2.0", "available"],
			["v1.1.0-rc.1", "v1.1.0-rc.1", "v1.1.0", "available"],
			["v1.1.0", "v1.1.0", "v1.1.0-rc.2", "current"],
		];
		for (const [running, installed, latest, status] of table) {
			test(`running ${running}, installed ${installed}, latest ${latest}: ${status}`, async () => {
				await withUpdaterDir(async (dir) => {
					const exe = await installApp(dir, [...new Set([running, installed])], installed, running);
					const u = createUpdater(ID, options(dir, exe, fakeFetch([release(latest)])));
					expect(await u.check()).toEqual({ status, running, release: latest, installed });
				});
			});
		}

		test("an app that does not run from versions/ is refused with conflict before the feed is read", async () => {
			await withUpdaterDir(async (dir) => {
				await installApp(dir, ["v1.0.0"], "v1.0.0");
				await mkdir(join(dir, "checkout"));
				await writeFile(join(dir, "checkout", APP), "");
				const seen: Seen[] = [];
				const u = createUpdater(ID, options(dir, join(dir, "checkout", APP), fakeFetch([release("v1.1.0")], seen)));
				expect(failureOf(await rejection(u.check())).class).toBe("conflict");
				expect(failureOf(await rejection(u.update())).class).toBe("conflict");
				expect(seen).toHaveLength(0);
			});
		});

	});

	describe("updater asset names", () => {
		test("one tarball per OS and arch, in the release script's names", () => {
			expect(assetName("demo", "v1.2.3", "linux", "x64")).toBe("demo_v1.2.3_linux_amd64.tar.gz");
			expect(assetName("demo", "v1.2.3", "linux", "arm64")).toBe("demo_v1.2.3_linux_arm64.tar.gz");
			expect(assetName("demo", "v1.2.3", "darwin", "arm64")).toBe("demo_v1.2.3_darwin_arm64.tar.gz");
			expect(assetName("demo", "v1.2.3", "darwin", "x64")).toBe("demo_v1.2.3_darwin_amd64.tar.gz");
		});

		test("no release for Windows or a 32-bit CPU: not_found", () => {
			for (const [platform, arch] of [
				["win32", "x64"],
				["linux", "ia32"],
			] as const) {
				let thrown: unknown;
				try {
					assetName("demo", "v1.2.3", platform, arch);
				} catch (error) {
					thrown = error;
				}
				expect(failureOf(thrown).class).toBe("not_found");
			}
		});

		test("a release without this machine's tarball fails at feed and changes nothing", async () => {
			await withUpdaterDir(async (dir) => {
				const exe = await installApp(dir, ["v1.0.0"], "v1.0.0");
				const other = { tag: "v1.1.0", assets: { "demo_v1.1.0_plan9_mips.tar.gz": "x", SHA256SUMS: "" } };
				const u = createUpdater(ID, options(dir, exe, fakeFetch([other])));
				const f = failureOf(await rejection(u.update()));
				expect([f.class, f.details?.step]).toEqual(["not_found", "feed"]);
				expect(await snapshot(dir)).toEqual({ current: "versions/v1.0.0", versions: ["v1.0.0"], downloads: [] });
			});
		});
	});

	describe("updater failed steps", () => {
		const sumsCases: [string, (tag: string) => string | undefined, string][] = [
			["a mismatched checksum", (tag) => `${"a".repeat(64)}  ${localAsset(tag)}\n`, "remote"],
			["a SHA256SUMS without the tarball", () => `${"a".repeat(64)}  install.sh\n`, "remote"],
			["a SHA256SUMS that lists the tarball twice", (tag) => `${"a".repeat(64)}  ${localAsset(tag)}\n${"b".repeat(64)}  ${localAsset(tag)}\n`, "remote"],
		];
		for (const [name, sums, cls] of sumsCases) {
			test(`${name} stops the update at verify; the install is as it was`, async () => {
				await withUpdaterDir(async (dir) => {
					const exe = await installApp(dir, ["v1.0.0"], "v1.0.0");
					const { log, lines } = capture();
					const u = createUpdater(ID, options(dir, exe, fakeFetch([release("v1.1.0", sums("v1.1.0"))])));
					const f = failureOf(await withLogger(log, () => rejection(u.update())));
					expect([f.class, f.details?.step]).toEqual([cls, "verify"]);
					expect(await snapshot(dir)).toEqual({ current: "versions/v1.0.0", versions: ["v1.0.0"], downloads: [] });
					const line = lines.map(parse).find((l) => l.event_name === "update.fail");
					expect([line?.severity_text, line?.["update.step"], line?.["update.version"]]).toEqual(["ERROR", "verify", "v1.1.0"]);
				});
			});
		}

		test("a release without SHA256SUMS stops at verify with not_found", async () => {
			await withUpdaterDir(async (dir) => {
				const exe = await installApp(dir, ["v1.0.0"], "v1.0.0");
				const rel = release("v1.1.0");
				delete rel.assets.SHA256SUMS;
				const f = failureOf(await rejection(createUpdater(ID, options(dir, exe, fakeFetch([rel]))).update()));
				expect([f.class, f.details?.step]).toEqual(["not_found", "verify"]);
				expect(await snapshot(dir)).toEqual({ current: "versions/v1.0.0", versions: ["v1.0.0"], downloads: [] });
			});
		});

		test("a download shorter than the asset's size stops at download and leaves no file", async () => {
			await withUpdaterDir(async (dir) => {
				const exe = await installApp(dir, ["v1.0.0"], "v1.0.0");
				const base = fakeFetch([release("v1.1.0")]);
				const short = (async (input: string | URL | Request, init?: RequestInit) => {
					const res = await base(input, init);
					return String(input).startsWith(STORAGE) ? new Response((await res.text()).slice(0, 5)) : res;
				}) as typeof fetch;
				const f = failureOf(await rejection(createUpdater(ID, options(dir, exe, short)).update()));
				expect([f.class, f.details?.step]).toEqual(["remote", "download"]);
				expect(await snapshot(dir)).toEqual({ current: "versions/v1.0.0", versions: ["v1.0.0"], downloads: [] });
			});
		});

		const feedCases: [string, () => Response, string][] = [
			["404", () => new Response("{}", { status: 404 }), "not_found"],
			["401", () => new Response("{}", { status: 401 }), "auth"],
			["403 with the rate limit used up", () => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800000000" } }), "remote"],
			["429", () => new Response("{}", { status: 429 }), "remote"],
			["403", () => new Response("{}", { status: 403 }), "permission"],
			["500", () => new Response("{}", { status: 500 }), "remote"],
			["a body that is not JSON", () => new Response("<html>"), "remote"],
			["a tag that is not a version", () => Response.json({ tag_name: "../../x", assets: [] }), "remote"],
		];
		for (const [name, answer, cls] of feedCases) {
			test(`a feed answer of ${name} is ${cls} at feed; the install is as it was`, async () => {
				await withUpdaterDir(async (dir) => {
					const exe = await installApp(dir, ["v1.0.0"], "v1.0.0");
					const f = failureOf(await rejection(createUpdater(ID, options(dir, exe, fakeFetch([], [], answer))).update()));
					expect([f.class, f.details?.step]).toEqual([cls, "feed"]);
					expect(await snapshot(dir)).toEqual({ current: "versions/v1.0.0", versions: ["v1.0.0"], downloads: [] });
				});
			});
		}

		test("a rate limit names the time it resets", async () => {
			await withUpdaterDir(async (dir) => {
				const exe = await installApp(dir, ["v1.0.0"], "v1.0.0");
				const answer = () => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800000000" } });
				const f = failureOf(await rejection(createUpdater(ID, options(dir, exe, fakeFetch([], [], answer))).check()));
				expect(f.nextStep).toContain("2027-01-15T08:00:00.000Z");
			});
		});

		test("an unreachable feed is remote at feed", async () => {
			await withUpdaterDir(async (dir) => {
				const exe = await installApp(dir, ["v1.0.0"], "v1.0.0");
				const down = (async () => {
					throw new TypeError("fetch failed");
				}) as unknown as typeof fetch;
				const f = failureOf(await rejection(createUpdater(ID, options(dir, exe, down)).update()));
				expect([f.class, f.details?.step]).toEqual(["remote", "feed"]);
			});
		});

		test("a 404 without a token names the secret github_token", async () => {
			await withUpdaterDir(async (dir) => {
				const exe = await installApp(dir, ["v1.0.0"], "v1.0.0");
				const f = failureOf(await rejection(createUpdater(ID, options(dir, exe, fakeFetch([]))).check()));
				expect(f.nextStep).toContain("github_token");
			});
		});

		test("a named version that is not a tag is a usage failure, before the feed", async () => {
			await withUpdaterDir(async (dir) => {
				const exe = await installApp(dir, ["v1.0.0"], "v1.0.0");
				const seen: Seen[] = [];
				const u = createUpdater(ID, options(dir, exe, fakeFetch([], seen)));
				expect(failureOf(await rejection(u.update({ version: "../v2" }))).class).toBe("usage");
				expect(seen).toHaveLength(0);
			});
		});

		test("a named older version is fetched by its tag: a downgrade only by name", async () => {
			await withUpdaterDir(async (dir) => {
				const exe = await installApp(dir, ["v1.0.0"], "v1.0.0");
				const seen: Seen[] = [];
				const u = createUpdater(ID, options(dir, exe, fakeFetch([release("v1.0.0"), release("v0.9.0", "")], seen)));
				expect((await u.update()).status).toBe("current");
				expect(seen.map((s) => s.url)).toEqual([`${API}/repos/${REPO}/releases/latest`]);
				const f = failureOf(await rejection(u.update({ version: "v0.9.0" })));
				expect(f.details?.step).toBe("verify");
				expect(seen.map((s) => s.url)).toContain(`${API}/repos/${REPO}/releases/tags/v0.9.0`);
			});
		});
	});

	describe("updater token", () => {
		test("the token from the store goes to the feed's address only, never to the redirect's host", async () => {
			await withUpdaterDir(async (dir) => {
				const exe = await installApp(dir, ["v1.0.0"], "v1.0.0");
				const seen: Seen[] = [];
				const secrets = { load: async (name: string) => (name === "github_token" ? "tok-123" : "") };
				const u = createUpdater(ID, options(dir, exe, fakeFetch([release("v1.1.0", "")], seen), { secrets }));
				await rejection(u.update());
				const api = seen.filter((s) => s.url.startsWith(API));
				const storage = seen.filter((s) => s.url.startsWith(STORAGE));
				expect(api.length).toBeGreaterThan(0);
				expect(storage.length).toBeGreaterThan(0);
				expect(api.every((s) => s.auth === "Bearer tok-123")).toBe(true);
				expect(storage.every((s) => s.auth === null)).toBe(true);
			});
		});

		test("no secret github_token: no Authorization header", async () => {
			await withUpdaterDir(async (dir) => {
				const exe = await installApp(dir, ["v1.0.0"], "v1.0.0");
				const seen: Seen[] = [];
				const secrets = {
					load: async (name: string): Promise<string> => {
						throw new Failure("not_found", `no secret ${name}`, "set it");
					},
				};
				await createUpdater(ID, options(dir, exe, fakeFetch([release("v1.0.0")], seen), { secrets })).check();
				expect(seen.map((s) => s.auth)).toEqual([null]);
			});
		});

		test("a store that does not open fails the feed step with the store's class", async () => {
			await withUpdaterDir(async (dir) => {
				const exe = await installApp(dir, ["v1.0.0"], "v1.0.0");
				const secrets = {
					load: async (): Promise<string> => {
						throw new Failure("auth", "the store does not open", "check the pepper");
					},
				};
				const f = failureOf(await rejection(createUpdater(ID, options(dir, exe, fakeFetch([]), { secrets })).update()));
				expect([f.class, f.details?.step]).toEqual(["auth", "feed"]);
			});
		});
	});

	describe("updater mode and interval", () => {
		test("the app's default mode, unless the setting names one", () => {
			const base = { repo: REPO, root: "/nonexistent" } as const;
			try {
				expect(createUpdater(ID, { ...base, defaultMode: "auto" }).mode).toBe("auto");
				expect(createUpdater(ID, { ...base, defaultMode: "manual" }).mode).toBe("manual");
				expect(createUpdater(ID, { ...base, defaultMode: "auto", settings: { mode: "manual" } }).mode).toBe("manual");
				expect(createUpdater(ID, { ...base, defaultMode: "manual", settings: { mode: "auto" } }).mode).toBe("auto");
			} finally {
				dropUpdateSection();
			}
		});

		test("updateSettings: 6h by default; the file and the environment set mode and interval", async () => {
			await withUpdaterDir(async (dir) => {
				const schema = z.object({ update: updateSettings() });
				const env = { DEMO_CONFIG_DIR: dir, DEMO_UPDATE_MODE: undefined, DEMO_UPDATE_INTERVAL: undefined };
				expect(withEnv(env, () => loadConfig(ID_PREFIXED, schema)).update).toEqual({ interval: 6 * 3600_000 });
				await writeFile(join(dir, "config.json"), JSON.stringify({ update: { interval: "30m" } }));
				expect(withEnv({ ...env, DEMO_UPDATE_MODE: "auto" }, () => loadConfig(ID_PREFIXED, schema)).update).toEqual({ mode: "auto", interval: 30 * 60_000 });
				const f = failureOf(withEnv({ ...env, DEMO_UPDATE_MODE: "sometimes" }, () => thrownBy(() => loadConfig(ID_PREFIXED, schema))));
				expect(f.class).toBe("usage");
				addSection("settings", () => [])();
			});
		});

		test("an interval under 1m or over 168h is a usage failure: setTimeout fires at once past 24.8 days", () => {
			const f = failureOf(thrownBy(() => createUpdater(ID, { repo: REPO, defaultMode: "auto", settings: { interval: 59_000 } })));
			expect(f.class).toBe("usage");
			expect(createUpdater(ID, { repo: REPO, defaultMode: "auto", settings: { interval: 60_000 } }).intervalMs).toBe(60_000);
			const week = 7 * 24 * 3600_000;
			expect(createUpdater(ID, { repo: REPO, defaultMode: "auto", settings: { interval: week } }).intervalMs).toBe(week);
			expect(failureOf(thrownBy(() => createUpdater(ID, { repo: REPO, defaultMode: "auto", settings: { interval: week + 1 } }))).class).toBe("usage");
			dropUpdateSection();
		});

		test("doctor section update: mode and its source, interval, running and installed versions", async () => {
			await withUpdaterDir(async (dir) => {
				const exe = await installApp(dir, ["v1.0.0", "v1.1.0"], "v1.1.0", "v1.0.0");
				createUpdater(ID, { ...options(dir, exe, fakeFetch([])), settings: { mode: "auto", interval: 30 * 60_000 } });
				const items = (await buildReport(DOCTOR_ID)).sections.find((s) => s.name === "update")?.items ?? [];
				expect(Object.fromEntries(items.map((i) => [i.key, [i.value, i.source]]))).toEqual({
					"update.mode": ["auto", "setting"],
					"update.interval": ["30m0s", undefined],
					repo: [REPO, undefined],
					folder: [dir, undefined],
					running: ["v1.0.0", undefined],
					installed: ["v1.1.0", undefined],
					versions: ["v1.1.0 v1.0.0", undefined],
				});
				createUpdater(ID, options(dir, join(dir, APP), fakeFetch([])));
				const off = (await buildReport(DOCTOR_ID)).sections.find((s) => s.name === "update")?.items ?? [];
				expect(off.find((i) => i.key === "running")?.value).toBe("not an installed release; updates are off");
				expect(off.find((i) => i.key === "update.mode")?.source).toBe("default");
			});
		});

		test("auto: a check at start, then one after each wait of the interval, until the app stops", async () => {
			await withUpdaterDir(async (dir) => {
				const exe = await installApp(dir, ["v1.0.0"], "v1.0.0");
				const seen: Seen[] = [];
				const waits: number[] = [];
				let checksAtWait: number[] = [];
				let u: Updater | undefined;
				const result = await runInProcess(async (app) => {
					u = createUpdater(ID, {
						...options(dir, exe, fakeFetch([release("v1.0.0")], seen)),
						defaultMode: "auto",
						settings: { interval: 120_000 },
						wait: async (ms) => {
							waits.push(ms);
							checksAtWait = [...checksAtWait, seen.length];
							if (waits.length === 3) app.stop();
						},
					});
					u.start(app);
					await new Promise((resolve) => app.signal.addEventListener("abort", resolve));
				});
				expect(result.exitCode).toBe(0);
				expect(waits).toEqual([120_000, 120_000, 120_000]);
				expect(checksAtWait).toEqual([1, 2, 3]);
				const events = result.lines.map(parse).map((l) => l.event_name);
				expect(events.filter((e) => e === "update.check")).toHaveLength(3);
				expect(events).toContain("update.start");
			});
		});

		test("manual: start checks nothing", async () => {
			await withUpdaterDir(async (dir) => {
				const exe = await installApp(dir, ["v1.0.0"], "v1.0.0");
				const seen: Seen[] = [];
				const result = await runInProcess(async (app) => {
					createUpdater(ID, options(dir, exe, fakeFetch([release("v1.1.0")], seen))).start(app);
					await new Promise((resolve) => setTimeout(resolve, 50));
				});
				expect(result.exitCode).toBe(0);
				expect(seen).toHaveLength(0);
				const start = result.lines.map(parse).find((l) => l.event_name === "update.start");
				expect([start?.["update.mode"], start?.["update.installed"]]).toEqual(["manual", true]);
			});
		});

		test("auto, not installed from a release: no task, one update.start line that says so", async () => {
			await withUpdaterDir(async (dir) => {
				const seen: Seen[] = [];
				const result = await runInProcess(async (app) => {
					createUpdater(ID, options(dir, join(dir, APP), fakeFetch([release("v1.1.0")], seen), { defaultMode: "auto" })).start(app);
					await new Promise((resolve) => setTimeout(resolve, 50));
				});
				expect(seen).toHaveLength(0);
				const start = result.lines.map(parse).find((l) => l.event_name === "update.start");
				expect([start?.["update.mode"], start?.["update.installed"]]).toEqual(["auto", false]);
			});
		});
	});

}

const ID_PREFIXED = { name: APP, prefix: "" };
const DOCTOR_ID = { ...ID, instanceId: "01JBX7Q2M9K4T8V6W3R5N1P0ZD", pid: 1, prefix: "" };

function thrownBy(fn: () => unknown): unknown {
	try {
		fn();
	} catch (error) {
		return error;
	}
	throw new Error("nothing was thrown");
}
