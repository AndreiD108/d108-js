// Helpers a cases file may use under either runner: they import no runner.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Runs body with a new empty directory and removes it afterwards. */
export async function withTempDir(body: (dir: string) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "d108-js-"));
	try {
		await body(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** Runs body with the variables set in process.env (undefined removes one), puts the old values back and returns what body returned. */
export function withEnv<T>(vars: Record<string, string | undefined>, body: () => T): T {
	const before = new Map<string, string | undefined>();
	for (const [name, value] of Object.entries(vars)) {
		before.set(name, process.env[name]);
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	try {
		return body();
	} finally {
		for (const [name, value] of before) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
}

/** withEnv for an async body: the variables stay set until its promise settles. */
export async function withEnvAsync<T>(vars: Record<string, string | undefined>, body: () => Promise<T>): Promise<T> {
	const before = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]));
	setVars(vars);
	try {
		return await body();
	} finally {
		setVars(before);
	}
}

function setVars(vars: Record<string, string | undefined>): void {
	for (const [name, value] of Object.entries(vars)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
}

/** Returns what the promise rejects with; throws when it resolves. */
export async function rejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (reason) {
		return reason;
	}
	throw new Error("the promise resolved; a rejection was expected");
}
