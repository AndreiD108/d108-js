// The daemon's side: the directory, the stale-socket check and the bind.
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, type Stats, unlinkSync, writeSync } from "node:fs";
import { connect } from "node:net";
import { dirname } from "node:path";
import { Failure } from "../failure/failure.ts";
import { checkLength, checkOwner, codeOf, fsFailure, ownedDir } from "./check.ts";

/** Bounds listenSocket's check for a daemon that answers on an existing socket. */
export const PROBE_TIMEOUT_MS = 1000;

/** Closes what listen opened. */
export type Closer = () => void | Promise<void>;

/**
 * Makes the socket at path for a daemon: the directory created 0700 (or set to 0700 when the
 * user owns it), a stale socket file removed, a live one or another user's refused, then
 * listen(path) binds it and the socket is set to 0600. Starts of the same socket take turns
 * through the lock file <path>.lock (O_EXCL, the holder's pid; a dead holder's lock is broken), so
 * the stale-file removal and the bind of one start never interleave with another's. The returned closer runs listen's closer
 * and then removes the socket file, if it is still the one bound. Every refusal is a Failure
 * with a next step.
 */
export async function listenSocket(path: string, listen: (path: string) => Closer | Promise<Closer>): Promise<Closer> {
	checkLength(path);
	const dir = dirname(path);
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
	} catch (error) {
		throw fsFailure(error, dir);
	}
	const st = ownedDir(dir);
	if ((st.mode & 0o777) !== 0o700) {
		try {
			chmodSync(dir, 0o700);
		} catch (error) {
			throw fsFailure(error, dir);
		}
	}
	let close: Closer;
	try {
		close = await withStartLock(path, async () => {
			await clearStale(path);
			return listen(path);
		});
	} catch (error) {
		if (error instanceof Failure) throw error;
		if (codeOf(error) === "EADDRINUSE") {
			throw new Failure("conflict", `another daemon took ${path} while this one started`, "stop the running daemon first, or use it", {
				details: { path },
				cause: error,
			});
		}
		const message = error instanceof Error ? error.message : String(error);
		throw new Failure("internal", `cannot listen on ${path}: ${message}`, "check the runtime directory", { details: { path }, cause: error });
	}
	let bound: Stats;
	try {
		// The 0700 directory keeps other users out between bind and chmod.
		chmodSync(path, 0o600);
		bound = lstatSync(path);
	} catch (error) {
		await close();
		removeIfSame(path, undefined);
		throw fsFailure(error, path);
	}
	let closed: Promise<void> | undefined;
	return () => {
		closed ??= (async () => {
			try {
				await close();
			} finally {
				removeIfSame(path, bound);
			}
		})();
		return closed;
	};
}

/** How long a start waits for another start of the same socket to finish its turn. */
const START_LOCK_WAIT_MS = 2 * PROBE_TIMEOUT_MS + 1000;

async function withStartLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
	const lock = `${path}.lock`;
	const deadline = performance.now() + START_LOCK_WAIT_MS;
	for (;;) {
		try {
			const fd = openSync(lock, "wx", 0o600);
			try {
				writeSync(fd, String(process.pid));
			} finally {
				closeSync(fd);
			}
			break;
		} catch (error) {
			if (codeOf(error) !== "EEXIST") throw fsFailure(error, lock);
		}
		if (holderDead(lock)) {
			removeIfSame(lock, undefined);
			continue;
		}
		if (performance.now() > deadline) {
			throw new Failure("conflict", `another start of this daemon holds ${lock}`, "wait for it to finish; if no daemon is starting, remove the lock file", {
				details: { path: lock },
			});
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	try {
		return await fn();
	} finally {
		removeIfSame(lock, undefined);
	}
}

/** A lock whose pid names no running process. An empty lock is a holder between its open and its write. */
function holderDead(lock: string): boolean {
	let pid: number;
	try {
		pid = Number(readFileSync(lock, "utf8"));
	} catch {
		return false;
	}
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return codeOf(error) === "ESRCH";
	}
}

function removeIfSame(path: string, bound: Stats | undefined): void {
	try {
		const now = lstatSync(path);
		if (bound === undefined || (now.ino === bound.ino && now.dev === bound.dev)) unlinkSync(path);
	} catch {
		// Gone already, or not ours to remove.
	}
}

// clearStale removes a socket file nobody answers on, and refuses one that is not the user's,
// not a socket, or live.
async function clearStale(path: string): Promise<void> {
	let st: Stats;
	try {
		st = lstatSync(path);
	} catch (error) {
		if (codeOf(error) === "ENOENT") return;
		throw fsFailure(error, path);
	}
	checkOwner(st, path);
	if (!st.isSocket()) {
		throw new Failure("conflict", `${path} exists and is not a socket`, "move the file away, then start the daemon again", { details: { path } });
	}
	if (await answers(path)) {
		throw new Failure("conflict", `another daemon answers on ${path}`, "stop the running daemon first, or use it", { details: { path } });
	}
	// A rename is atomic: only the file probed is removed, never a socket another daemon bound
	// after the probe.
	const moved = `${path}.stale-${randomBytes(4).toString("hex")}`;
	try {
		renameSync(path, moved);
	} catch (error) {
		if (codeOf(error) === "ENOENT") return;
		throw fsFailure(error, path);
	}
	const now = lstatSync(moved);
	if (now.ino !== st.ino || now.dev !== st.dev) {
		try {
			linkSync(moved, path);
		} finally {
			unlinkSync(moved);
		}
		throw new Failure("conflict", `another daemon took ${path} while this one started`, "stop the running daemon first, or use it", {
			details: { path },
		});
	}
	unlinkSync(moved);
}

function answers(path: string): Promise<boolean> {
	return new Promise((resolve, reject) => {
		const conn = connect(path);
		const timer = setTimeout(() => {
			conn.destroy();
			reject(new Failure("internal", `cannot check the socket ${path}: no answer in ${PROBE_TIMEOUT_MS} ms`, "check the runtime directory", { details: { path } }));
		}, PROBE_TIMEOUT_MS);
		conn.once("connect", () => {
			clearTimeout(timer);
			conn.destroy();
			resolve(true);
		});
		conn.once("error", (error) => {
			clearTimeout(timer);
			const code = codeOf(error);
			if (code === "ECONNREFUSED" || code === "ENOENT") resolve(false);
			else reject(new Failure("internal", `cannot check the socket ${path}: ${error.message}`, "check the runtime directory", { details: { path }, cause: error }));
		});
	});
}
