// Updates an app installed from its release tarballs, with no root, in the two house patterns:
// auto (the app checks at start and on an interval) and manual (only `<app> update` runs it).
//
// The install folder, ~/.local/lib/<app>/ (layout.ts):
//   versions/<tag>/   one unpacked release tarball each; the app's binary inside it
//   current           symlink to versions/<tag>; ~/.local/bin/<app> links to current/<binary>
//   downloads/        one work folder per update run, removed when it ends or at the next check
//   running/<pid>     the version each live process of the app runs
//   updates.jsonl     one line per switch, for `<app> updates history`
//   versions/.lock    held while a process publishes, moves current or prunes
// An update unpacks the new release beside the running one and renames a new link over current,
// so the running process keeps its folder and the next start runs the new version. A sandbox
// profile sees the binary's real path, versions/<tag>/<binary>, and matches it with a glob over
// versions/*. Kept are the current version, the newest one older than it, and every version a
// live process runs; the rest are removed at a start.
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { gt, gte } from "semver";
import { z } from "zod";
import { duration } from "../config/config.ts";
import { formatDuration } from "../config/duration.ts";
import { addSection } from "../doctor/doctor.ts";
import { Failure, toFailure } from "../failure/failure.ts";
import type { Identity } from "../identity/identity.ts";
import type { App } from "../lifecycle/lifecycle.ts";
import { currentLogger, withLogger } from "../logging/logging.ts";
import type { Logger } from "../logging/logging.ts";
import type { Store } from "../secrets/secrets.ts";
import { assetName, download, expectedDigest, type Feed, findAsset, readRelease, type Release } from "./feed.ts";
import {
	appendHistory,
	cleanDownloads,
	currentTag,
	type HistoryEntry,
	installedTagsSync,
	isTag,
	type Layout,
	layoutOf,
	markRunning,
	newWorkDir,
	prune,
	publish,
	readHistory,
	runningTag,
	switchTo,
	unmarkRunning,
	withLock,
} from "./layout.ts";

export { updateCommands } from "./command.ts";
export type { HistoryEntry } from "./layout.ts";

export const MODES = ["auto", "manual"] as const;
/** auto: the app checks at start and on an interval; manual: nothing checks until `<app> update`. */
export type Mode = (typeof MODES)[number];

/** The secret that holds a token for a private repo's releases. */
export const TOKEN_SECRET = "github_token";
export const DEFAULT_INTERVAL = "6h";
export const MIN_INTERVAL_MS = 60_000;
/** 168h; a wait past setTimeout's 24.8-day limit would fire at once. */
export const MAX_INTERVAL_MS = 7 * 24 * 3600_000;
export const GITHUB_API = "https://api.github.com";

/** The steps of an update; a failed one is an ERROR line update.fail naming it. */
export type Step = "feed" | "download" | "verify" | "unpack" | "switch";

/**
 * The update settings for the app's config schema, under the key update: `update.mode` (auto or
 * manual; unset means the app's default) and `update.interval` (default 6h).
 */
export function updateSettings() {
	return z.object({
		mode: z.enum(MODES).optional(),
		interval: duration().prefault(DEFAULT_INTERVAL),
	});
}

export type UpdaterOptions = {
	/** The GitHub repo the releases come from: "owner/name". */
	repo: string;
	/** The app's mode when the setting is unset: auto for a private app, manual for a public one. */
	defaultMode: Mode;
	/** The loaded update settings (updateSettings()). */
	settings?: { mode?: Mode | undefined; interval?: number | undefined };
	/** The app's store; a private repo's token is read from its secret github_token. */
	secrets?: Pick<Store, "load">;
	/** The app's executable inside a version folder. Default: the app's name. */
	binary?: string;
	/** The install folder. Default ~/.local/lib/<app>. */
	root?: string;
	/** The releases API. Default https://api.github.com. */
	api?: string;
	/** Tests set these: the running executable, the platform and arch, fetch, and the wait between checks. */
	execPath?: string;
	platform?: string;
	arch?: string;
	fetch?: typeof fetch;
	wait?: (ms: number, signal: AbortSignal) => Promise<void>;
};

/**
 * available: a newer release exists (check only). current: the latest release runs. pending: the
 * latest release is installed and runs from the next start. updated: this call installed it.
 */
export type Status = "available" | "current" | "pending" | "updated";

export type Outcome = {
	status: Status;
	/** The version this process runs. */
	running: string;
	/** The release the feed named: the latest, or the one asked for. */
	release: string;
	/** The version the next start runs. */
	installed: string;
};

export type Updater = {
	readonly mode: Mode;
	readonly intervalMs: number;
	/** Reads the feed and compares; changes nothing. */
	check(options?: { signal?: AbortSignal }): Promise<Outcome>;
	/**
	 * Installs the latest release when it is newer than the running and the installed version, or
	 * the release tagged version, older too. A failed step leaves the install as it was.
	 */
	update(options?: { version?: string; signal?: AbortSignal }): Promise<Outcome>;
	/**
	 * Call once at the app's start, under run: marks this process's version, removes interrupted
	 * downloads and unneeded versions, and in auto mode starts the background task that checks
	 * and updates now and then every interval.
	 */
	start(app: Pick<App, "task" | "onStop" | "log">): void;
	/** The recorded switches, oldest first. */
	history(): HistoryEntry[];
};

/**
 * Makes the updater and registers the doctor section "update". An interval under 1m or over
 * 168h is a usage Failure.
 */
export function createUpdater(id: Pick<Identity, "name" | "version">, options: UpdaterOptions): Updater {
	const mode = options.settings?.mode ?? options.defaultMode;
	const intervalMs = options.settings?.interval ?? 6 * 3600_000;
	if (intervalMs < MIN_INTERVAL_MS || intervalMs > MAX_INTERVAL_MS) {
		throw new Failure("usage", `update.interval is ${formatDuration(intervalMs)}; it is 1m to 168h`, "set update.interval between 1m and 168h", {
			details: { key: "update.interval" },
		});
	}
	const u = new FileUpdater(id, options, mode, intervalMs);
	addSection("update", () => u.doctorItems());
	return u;
}

class FileUpdater implements Updater {
	readonly mode: Mode;
	readonly intervalMs: number;
	readonly #id: Pick<Identity, "name" | "version">;
	readonly #o: UpdaterOptions;
	readonly #layout: Layout;
	readonly #binary: string;

	constructor(id: Pick<Identity, "name" | "version">, o: UpdaterOptions, mode: Mode, intervalMs: number) {
		this.#id = id;
		this.#o = o;
		this.mode = mode;
		this.intervalMs = intervalMs;
		this.#layout = layoutOf(o.root ?? join(homedir(), ".local", "lib", id.name));
		this.#binary = o.binary ?? id.name;
	}

	history(): HistoryEntry[] {
		return readHistory(this.#layout);
	}

	async check(options: { signal?: AbortSignal } = {}): Promise<Outcome> {
		const { running, installed } = this.#installed();
		const release = await this.#step("feed", undefined, async () => readRelease(await this.#feed(), undefined, options.signal));
		const outcome = compare(running, installed, release.tag);
		currentLogger()?.event("update.check", attrs(outcome, this.mode));
		return outcome;
	}

	async update(options: { version?: string; signal?: AbortSignal } = {}): Promise<Outcome> {
		const { running, installed } = this.#installed();
		const named = options.version;
		if (named !== undefined && !isTag(named)) {
			throw new Failure("usage", `${named} is not a version`, "name a release tag such as v1.2.3", { details: { version: named } });
		}
		const feed = await this.#step("feed", named, () => this.#feed());
		const release = await this.#step("feed", named, () => readRelease(feed, named, options.signal));
		const log = currentLogger();
		const seen = compare(running, installed, release.tag);
		const wanted = named === undefined ? seen.status === "available" : release.tag !== installed;
		if (!wanted) {
			const outcome = { ...seen, status: installed === running ? "current" : "pending" } satisfies Outcome;
			log?.event("update.check", attrs(outcome, this.mode));
			return outcome;
		}
		await cleanDownloads(this.#layout).catch(() => []);
		const work = await this.#step("download", release.tag, () => newWorkDir(this.#layout));
		let done: { from: string; switched: boolean };
		try {
			const unpacked = await this.#fetchRelease(feed, release, work, options.signal);
			done = await this.#commit(release.tag, named !== undefined, unpacked);
		} finally {
			await rm(work, { recursive: true, force: true }).catch(() => {});
		}
		if (!done.switched) {
			const outcome = compare(running, done.from, release.tag);
			log?.event("update.check", attrs(outcome, this.mode));
			return outcome;
		}
		const outcome: Outcome = { status: "updated", running, release: release.tag, installed: release.tag };
		log?.event("update.install", { "update.from": done.from, "update.to": release.tag, "update.running": running, "update.mode": this.mode });
		return outcome;
	}

	start(app: Pick<App, "task" | "onStop" | "log">): void {
		const running = runningTag(this.#layout, this.#o.execPath ?? process.execPath);
		if (running === undefined) {
			app.log.event("update.start", { "update.mode": this.mode, "update.installed": false });
			return;
		}
		app.onStop("updater", () => unmarkRunning(this.#layout));
		app.task("updater", (signal) =>
			withLogger(app.log, async () => {
				await this.#housekeeping(running, app.log);
				app.log.event("update.start", {
					"update.mode": this.mode,
					"update.installed": true,
					"update.running": running,
					"update.interval_ms": this.intervalMs,
				});
				if (this.mode === "manual") return;
				const wait = this.#o.wait ?? sleep;
				while (!signal.aborted) {
					// A failed step already wrote its ERROR line; the next interval tries again.
					await this.update({ signal }).catch(() => {});
					await wait(this.intervalMs, signal);
				}
			}),
		);
	}

	doctorItems(): { key: string; value: string; source?: string }[] {
		const running = runningTag(this.#layout, this.#o.execPath ?? process.execPath);
		const items = [
			{ key: "update.mode", value: this.mode, source: this.#o.settings?.mode === undefined ? "default" : "setting" },
			{ key: "update.interval", value: formatDuration(this.intervalMs) },
			{ key: "repo", value: this.#o.repo },
			{ key: "folder", value: this.#layout.root },
		];
		if (running === undefined) return [...items, { key: "running", value: "not an installed release; updates are off" }];
		return [
			...items,
			{ key: "running", value: running },
			{ key: "installed", value: currentTag(this.#layout) ?? "none" },
			{ key: "versions", value: installedTagsSync(this.#layout).join(" ") },
		];
	}

	#installed(): { running: string; installed: string } {
		const exe = this.#o.execPath ?? process.execPath;
		const running = runningTag(this.#layout, exe);
		if (running === undefined) {
			let real = exe;
			try {
				real = realpathSync(exe);
			} catch {}
			throw new Failure(
				"conflict",
				`${this.#id.name} runs from ${real}, not from an installed release under ${this.#layout.versions}`,
				"update a checkout with git pull and a rebuild; install a release with install.sh",
				{ details: { executable: real, folder: this.#layout.root } },
			);
		}
		return { running, installed: currentTag(this.#layout) ?? running };
	}

	async #feed(): Promise<Feed> {
		return {
			api: this.#o.api ?? GITHUB_API,
			repo: this.#o.repo,
			token: await this.#token(),
			userAgent: `${this.#id.name}/${this.#id.version}`,
			fetch: this.#o.fetch ?? fetch,
		};
	}

	async #token(): Promise<string | undefined> {
		if (this.#o.secrets === undefined) return undefined;
		try {
			return await this.#o.secrets.load(TOKEN_SECRET);
		} catch (error) {
			if (toFailure(error).class === "not_found") return undefined;
			throw error;
		}
	}

	async #fetchRelease(feed: Feed, release: Release, work: string, signal: AbortSignal | undefined): Promise<string> {
		const tag = release.tag;
		const name = assetName(this.#id.name, tag, this.#o.platform ?? process.platform, this.#o.arch ?? process.arch);
		const asset = await this.#step("feed", tag, async () => findAsset(release, name));
		const file = join(work, name);
		const digest = await this.#step("download", tag, () => download(feed, asset, file, signal));
		await this.#step("verify", tag, async () => {
			const expected = await expectedDigest(feed, release, name, signal);
			if (expected !== digest) {
				throw new Failure("remote", `${name} does not match its SHA256SUMS line`, "rerun the update; if it repeats, the release is broken", {
					details: { asset: name, expected, actual: digest },
				});
			}
		});
		const unpacked = join(work, "unpacked");
		await this.#step("unpack", tag, async () => {
			await untar(file, unpacked, signal);
			const st = await stat(join(unpacked, this.#binary)).catch(() => undefined);
			if (st === undefined || !st.isFile() || (st.mode & 0o111) === 0) {
				throw new Failure("remote", `${name} holds no executable ${this.#binary}`, "check the release's tarball", {
					details: { asset: name, binary: this.#binary },
				});
			}
		});
		return unpacked;
	}

	// Under the lock: current is read again, so a slower run never moves current below what a
	// faster one installed meanwhile, unless the version was named.
	async #commit(tag: string, named: boolean, unpacked: string): Promise<{ from: string; switched: boolean }> {
		return this.#step("switch", tag, () =>
			withLock(this.#layout, async () => {
				const from = currentTag(this.#layout) ?? tag;
				if (from === tag || (!named && gte(from, tag))) return { from, switched: false };
				await publish(this.#layout, tag, unpacked);
				await switchTo(this.#layout, tag);
				await appendHistory(this.#layout, { time: new Date().toISOString(), from, to: tag, mode: this.mode }).catch(() => {});
				return { from, switched: true };
			}),
		);
	}

	async #step<T>(step: Step, version: string | undefined, fn: () => Promise<T>): Promise<T> {
		try {
			return await fn();
		} catch (thrown) {
			const f = stepFailure(step, thrown);
			if (f.class !== "cancelled" && f.class !== "terminated") {
				const attrs: Record<string, unknown> = { "update.step": step, "update.mode": this.mode, error: f };
				if (version !== undefined) attrs["update.version"] = version;
				currentLogger()?.event("update.fail", attrs, { level: "error", body: `update failed at ${step}: ${f.message}` });
			}
			throw f;
		}
	}

	async #housekeeping(running: string, log: Logger): Promise<void> {
		try {
			await markRunning(this.#layout, running);
			await cleanDownloads(this.#layout);
			const removed = await withLock(this.#layout, () => prune(this.#layout, [running]));
			if (removed.length > 0) log.event("update.prune", { "update.removed": removed.join(" "), "update.running": running });
		} catch (error) {
			log.warn("update housekeeping failed", { error, "update.folder": this.#layout.root });
		}
	}
}

function compare(running: string, installed: string, release: string): Outcome {
	const newest = gte(installed, running) ? installed : running;
	let status: Status;
	if (gt(release, newest)) status = "available";
	else if (installed !== running) status = "pending";
	else status = "current";
	return { status, running, release, installed };
}

function attrs(o: Outcome, mode: Mode): Record<string, unknown> {
	return { "update.status": o.status, "update.running": o.running, "update.release": o.release, "update.installed": o.installed, "update.mode": mode };
}

// A step's error as a Failure that names the step in its details; a file system error is classed by its code.
function stepFailure(step: Step, thrown: unknown): Failure {
	const code = (thrown as { code?: unknown } | null)?.code;
	let f: Failure;
	if (!(thrown instanceof Failure) && typeof code === "string" && /^E[A-Z]+$/.test(code)) {
		const denied = code === "EACCES" || code === "EPERM" || code === "EROFS";
		f = new Failure(denied ? "permission" : "internal", `the ${step} step failed: ${(thrown as Error).message}`, "check that the install folder is writable and the disk has room, then rerun", {
			details: { code },
			cause: thrown,
		});
	} else {
		f = toFailure(thrown);
	}
	if (f.class === "cancelled" || f.class === "terminated") return f;
	return new Failure(f.class, f.message, f.nextStep, { details: { ...f.details, step }, cause: f.cause ?? thrown });
}

async function untar(file: string, dir: string, signal: AbortSignal | undefined): Promise<void> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await new Promise<void>((resolve, reject) => {
		execFile("tar", ["-xzf", file, "-C", dir], { signal }, (error, _stdout, stderr) => {
			if (error === null) return resolve();
			if (error.name === "AbortError") return reject(error);
			reject(
				new Failure("internal", `tar could not unpack ${file}`, "check the disk has room and rerun", {
					details: { stderr: String(stderr).trim().slice(0, 500) },
					cause: error,
				}),
			);
		});
	});
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		}
		signal.addEventListener("abort", done, { once: true });
	});
}
