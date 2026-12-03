// An installed app's folder for the updater's tests: versions/<tag>/<app> files and the current link.
import { createHash } from "node:crypto";
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { addSection } from "../src/doctor/doctor.ts";
import { withTempDir } from "./helpers.ts";

export const APP = "demo";
export const REPO = "owner/demo";

/** Makes root/versions/<tag>/demo for each tag and current -> versions/<current>; returns the running executable's path. */
export async function installApp(root: string, tags: readonly string[], current: string, running = current): Promise<string> {
	for (const tag of tags) {
		const dir = join(root, "versions", tag);
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, APP), `#!/bin/sh\necho ${tag}\n`);
		await chmod(join(dir, APP), 0o755);
	}
	await symlink(`versions/${current}`, join(root, "current"));
	return join(root, "versions", running, APP);
}

export function sha256(data: Uint8Array | string): string {
	return createHash("sha256").update(data).digest("hex");
}

/** The tarball's asset name on this machine, as the release script names it. */
export function localAsset(tag: string): string {
	const os = process.platform === "darwin" ? "darwin" : "linux";
	const arch = process.arch === "arm64" ? "arm64" : "amd64";
	return `${APP}_${tag}_${os}_${arch}.tar.gz`;
}

/** Removes the doctor section "update" createUpdater registers, so a later report has none. */
export function dropUpdateSection(): void {
	addSection("update", () => [])();
}

/** withTempDir, then dropUpdateSection. */
export async function withUpdaterDir(body: (dir: string) => Promise<void>): Promise<void> {
	try {
		await withTempDir(body);
	} finally {
		dropUpdateSection();
	}
}
