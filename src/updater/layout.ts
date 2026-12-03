// The install folder of a tarball-installed app and the file operations on it. Every change is
// a new entry beside the old ones plus a rename, so a process that runs a version never sees its
// folder change.
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { rcompare, valid } from "semver";
import { Failure } from "../failure/failure.ts";

const TAG = /^v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** Reports whether tag can name a version folder: a semver version, with or without a leading "v". */
export function isTag(tag: string): boolean {
	return TAG.test(tag) && valid(tag) !== null;
}

export type Layout = {
	readonly root: string;
	/** The symlink to versions/<tag>; the launcher and the next start follow it. */
	readonly current: string;
	readonly versions: string;
	/** One work folder per update run, <pid>-<hex>; a dead pid's folder is an interrupted run. */
	readonly downloads: string;
	/** One file per running process of the app, named by its pid and holding its version. */
	readonly running: string;
	/** One JSON line per switch. */
	readonly history: string;
	/** Held while one process publishes a version, moves current or prunes; it holds the pid. */
	readonly lock: string;
};

export function layoutOf(root: string): Layout {
	return {
		root,
		current: join(root, "current"),
		versions: join(root, "versions"),
		downloads: join(root, "downloads"),
		running: join(root, "running"),
		history: join(root, "updates.jsonl"),
		lock: join(root, "versions", ".lock"),
	};
}

/** The version folder execPath runs from, or undefined when it is not inside versions/. */
export function runningTag(layout: Layout, execPath: string): string | undefined {
	let real: string;
	let versions: string;
	try {
		real = realpathSync(execPath);
		versions = realpathSync(layout.versions);
	} catch {
		return undefined;
	}
	const rel = relative(versions, real);
	const tag = rel.split(sep)[0] ?? "";
	return rel.startsWith("..") || rel === tag || !isTag(tag) ? undefined : tag;
}

/** The version the current link names, or undefined when there is no link or it names no version folder. */
export function currentTag(layout: Layout): string | undefined {
	let target: string;
	try {
		target = readlinkSync(layout.current);
	} catch {
		return undefined;
	}
	const parts = target.split("/");
	const tag = parts[1] ?? "";
	return parts.length === 2 && parts[0] === "versions" && isTag(tag) ? tag : undefined;
}

/** Points current at versions/<tag>: a new link beside it, renamed over it. */
export async function switchTo(layout: Layout, tag: string): Promise<void> {
	const temp = `${layout.current}.${randomBytes(6).toString("hex")}.new`;
	await symlink(`versions/${tag}`, temp);
	try {
		await rename(temp, layout.current);
	} catch (error) {
		await unlink(temp).catch(() => {});
		throw error;
	}
}

/** Makes the work folder of one update run. */
export async function newWorkDir(layout: Layout): Promise<string> {
	const dir = join(layout.downloads, `${process.pid}-${randomBytes(6).toString("hex")}`);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	return dir;
}

/** Removes the work folders of runs whose process is gone; returns their names. */
export async function cleanDownloads(layout: Layout): Promise<string[]> {
	const removed: string[] = [];
	for (const name of await entries(layout.downloads)) {
		const pid = Number(name.split("-")[0]);
		if (Number.isInteger(pid) && pid > 0 && alive(pid)) continue;
		await rm(join(layout.downloads, name), { recursive: true, force: true });
		removed.push(name);
	}
	return removed;
}

/** Records that this process runs tag; liveTags reads it while the process lives. */
export async function markRunning(layout: Layout, tag: string): Promise<void> {
	await mkdir(layout.running, { recursive: true, mode: 0o700 });
	await writeFile(join(layout.running, String(process.pid)), `${tag}\n`, { mode: 0o600 });
}

export async function unmarkRunning(layout: Layout): Promise<void> {
	await rm(join(layout.running, String(process.pid)), { force: true });
}

/** The versions live processes run; the marks of dead processes are removed. */
export async function liveTags(layout: Layout): Promise<Set<string>> {
	const tags = new Set<string>();
	for (const name of await entries(layout.running)) {
		const file = join(layout.running, name);
		const pid = Number(name);
		if (!Number.isInteger(pid) || pid <= 0 || !alive(pid)) {
			await rm(file, { force: true });
			continue;
		}
		const tag = (await readFile(file, "utf8").catch(() => "")).trim();
		if (isTag(tag)) tags.add(tag);
	}
	return tags;
}

/** The version folders present, newest first. */
export async function installedTags(layout: Layout): Promise<string[]> {
	const tags: string[] = [];
	for (const name of await entries(layout.versions)) {
		if (isTag(name) && (await stat(join(layout.versions, name)).catch(() => undefined))?.isDirectory()) tags.push(name);
	}
	return tags.sort(rcompare);
}

/**
 * Removes the version folders no one needs: kept are the current one, the newest one older than
 * it (the way back), and every one a live process runs. Returns the removed tags.
 */
export async function prune(layout: Layout, running: Iterable<string>): Promise<string[]> {
	const current = currentTag(layout);
	if (current === undefined) return [];
	const keep = new Set([current, ...running, ...(await liveTags(layout))]);
	const tags = await installedTags(layout);
	const previous = tags.find((tag) => rcompare(tag, current) > 0);
	if (previous !== undefined) keep.add(previous);
	const removed: string[] = [];
	for (const tag of tags) {
		if (keep.has(tag)) continue;
		await rm(join(layout.versions, tag), { recursive: true, force: true });
		removed.push(tag);
	}
	return removed;
}

export type HistoryEntry = { time: string; from: string; to: string; mode: string };

export async function appendHistory(layout: Layout, entry: HistoryEntry): Promise<void> {
	await appendFile(layout.history, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

/** The recorded switches, oldest first; a line that does not parse is skipped. */
export function readHistory(layout: Layout): HistoryEntry[] {
	let text: string;
	try {
		text = readFileSync(layout.history, "utf8");
	} catch {
		return [];
	}
	const out: HistoryEntry[] = [];
	for (const line of text.split("\n")) {
		if (line === "") continue;
		try {
			const e = JSON.parse(line) as Partial<HistoryEntry>;
			if (typeof e.time === "string" && typeof e.from === "string" && typeof e.to === "string" && typeof e.mode === "string") {
				out.push({ time: e.time, from: e.from, to: e.to, mode: e.mode });
			}
		} catch {}
	}
	return out;
}

/** Synchronous listing for doctor: the version folders present, newest first. */
export function installedTagsSync(layout: Layout): string[] {
	try {
		return readdirSync(layout.versions)
			.filter((name) => isTag(name))
			.sort(rcompare);
	} catch {
		return [];
	}
}

export const LOCK_WAIT_MS = 10_000;
const LOCK_POLL_MS = 50;

export type LockOptions = {
	waitMs?: number;
	/** Tests: runs after a waiter read the holder's pid, before it acts on it. */
	afterRead?: (holder: number | undefined) => Promise<void>;
};

/**
 * Runs fn while holding the layout's lock, so publishing, the current link and pruning of two
 * processes never interleave. A lock whose pid is dead is broken; a live holder is waited for
 * up to waitMs, then a conflict Failure.
 */
export async function withLock<T>(layout: Layout, fn: () => Promise<T>, options: LockOptions = {}): Promise<T> {
	await mkdir(layout.versions, { recursive: true, mode: 0o700 });
	const deadline = Date.now() + (options.waitMs ?? LOCK_WAIT_MS);
	const mine = String(process.pid);
	for (;;) {
		try {
			const file = await open(layout.lock, "wx", 0o600);
			try {
				await file.writeFile(mine);
			} finally {
				await file.close();
			}
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		const holder = await lockHolder(layout.lock);
		await options.afterRead?.(holder);
		if (holder !== undefined && !alive(holder) && (await breakLock(layout, holder))) continue;
		if (Date.now() >= deadline) {
			const breaking = await stat(breakGuard(layout)).catch(() => undefined);
			const next = breaking
				? `a lock break stopped halfway; if no process of the app runs, remove ${breakGuard(layout)} and ${layout.lock}, then rerun`
				: holder === undefined
					? `if no process of the app runs, remove ${layout.lock}, then rerun`
					: "wait for it to finish and rerun";
			throw new Failure("conflict", `another process (pid ${holder ?? "unknown"}) is updating ${layout.root}`, next, {
				details: { lock: layout.lock, pid: holder },
			});
		}
		await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
	}
	try {
		return await fn();
	} finally {
		if ((await readFile(layout.lock, "utf8").catch(() => "")) === mine) await unlink(layout.lock).catch(() => {});
	}
}

function breakGuard(layout: Layout): string {
	return `${layout.lock}.break`;
}

async function lockHolder(lock: string): Promise<number | undefined> {
	const pid = Number((await readFile(lock, "utf8").catch(() => "")).trim());
	return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

// Only the holder of the break guard may remove a dead holder's lock, and it reads the lock again
// first: a lock someone made after the dead one went is never removed. Nobody else can replace
// the dead lock meanwhile, since creating the lock fails while it exists. A guard left by a
// breaker that died is not broken: the caller ends in a conflict that names it.
async function breakLock(layout: Layout, dead: number): Promise<boolean> {
	let guard: Awaited<ReturnType<typeof open>>;
	try {
		guard = await open(breakGuard(layout), "wx", 0o600);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	}
	try {
		await guard.close();
		if ((await lockHolder(layout.lock)) !== dead) return true;
		await unlink(layout.lock).catch(() => {});
		return true;
	} finally {
		await unlink(breakGuard(layout)).catch(() => {});
	}
}

/** Moves the unpacked release to versions/<tag> unless that folder exists: a published folder is complete and never replaced. */
export async function publish(layout: Layout, tag: string, unpacked: string): Promise<void> {
	const target = join(layout.versions, tag);
	if (await stat(target).catch(() => undefined)) return;
	await rename(unpacked, target);
}

async function entries(dir: string): Promise<string[]> {
	try {
		return await readdir(dir);
	} catch {
		return [];
	}
}

// EPERM means the pid lives under another user: alive.
function alive(pid: number): boolean {
	if (pid === process.pid) return true;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}
