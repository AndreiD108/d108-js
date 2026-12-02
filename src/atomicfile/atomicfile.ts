// Writes a file through a temp file and a rename, so a reader sees the old content or the new
// content, never a partial file.
import { randomBytes } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/**
 * Writes data to path with mode (0o600 for a secret). The parent directory is created with mode
 * 0o700 when it does not exist; the temp file is written beside the target, synced, closed and
 * renamed over it. On any failure the temp file is removed and path is untouched.
 */
export async function writeFileAtomic(path: string, data: string | Uint8Array, mode: number): Promise<void> {
	const dir = dirname(path);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const temp = join(dir, `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
	const file = await open(temp, "wx", 0o600);
	try {
		try {
			await file.chmod(mode);
			await file.writeFile(data);
			await file.sync();
		} finally {
			await file.close();
		}
		await rename(temp, path);
	} catch (failure) {
		// The temp file is a leftover at worst, so a failed removal is not reported.
		await rm(temp, { force: true }).catch(() => {});
		throw failure;
	}
}
