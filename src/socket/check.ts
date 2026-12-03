// The checks the daemon's listen and the client's dial share: path length, owner, directory.
import { lstatSync, type Stats } from "node:fs";
import { Failure } from "../failure/failure.ts";

type OwnerReader = (st: Stats, path: string) => number;

let ownerOf: OwnerReader = (st) => st.uid;

/** Test hook: replaces how a file's owner is read; returns the function that puts the previous one back. */
export function replaceOwner(fn: OwnerReader): () => void {
	const previous = ownerOf;
	ownerOf = fn;
	return () => {
		ownerOf = previous;
	};
}

export function uid(): number {
	return process.getuid?.() ?? -1;
}

/** The longest socket path that leaves room for the NUL in sun_path (108 bytes on Linux, 104 on macOS). */
export function maxPathBytes(): number {
	return process.platform === "darwin" ? 103 : 107;
}

export function checkLength(path: string): void {
	const n = Buffer.byteLength(path);
	const limit = maxPathBytes();
	if (n > limit) {
		throw new Failure("usage", `the socket path ${path} is ${n} bytes; the limit is ${limit}`, "point the app's <APP>_RUNTIME_DIR variable at a shorter directory", {
			details: { path },
		});
	}
}

export function checkOwner(st: Stats, path: string): void {
	const owner = ownerOf(st, path);
	if (owner !== uid()) {
		throw new Failure(
			"permission",
			`${path} belongs to user ${owner}, not to this user (${uid()})`,
			"remove it as its owner, or point the app's <APP>_RUNTIME_DIR variable at a directory you own",
			{ details: { path } },
		);
	}
}

/** Refuses a directory that is a symlink, not a directory, or another user's. */
export function ownedDir(dir: string): Stats {
	let st: Stats;
	try {
		st = lstatSync(dir);
	} catch (error) {
		throw fsFailure(error, dir);
	}
	if (!st.isDirectory()) {
		throw new Failure("conflict", `${dir} is not a directory`, "move it away, or point the app's <APP>_RUNTIME_DIR variable at a directory you own", {
			details: { path: dir },
		});
	}
	checkOwner(st, dir);
	return st;
}

export function codeOf(error: unknown): unknown {
	return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

export function fsFailure(error: unknown, path: string): Failure {
	const code = codeOf(error);
	const cls = code === "EACCES" || code === "EPERM" ? "permission" : "internal";
	const message = error instanceof Error ? error.message : String(error);
	return new Failure(cls, `cannot access ${path}: ${message}`, "check the runtime directory", { details: { path }, cause: error });
}
