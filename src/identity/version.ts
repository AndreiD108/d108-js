import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { dirname, resolve } from "node:path";

// The app's build gives this name a value: bun build --define BUILD_VERSION='"v1.4.2"'. The
// bundler replaces the name in this file too. In a run from source the name does not exist.
declare const BUILD_VERSION: string | undefined;

export type VersionSources = {
	/** The build's stamp; empty when the build set none. */
	stamp: string;
	/** `git status --porcelain=v2 --branch` of the checkout the program runs from; undefined outside one. */
	gitStatus(): string | undefined;
};

/**
 * Follows contract.md section 9.4: the build's stamp, then the revision of the checkout the
 * program runs from, with "-dirty" when the tree has changes, then "dev".
 */
export function resolveVersion(sources: VersionSources): string {
	if (sources.stamp !== "") return sources.stamp;
	return versionFromGitStatus(sources.gitStatus());
}

export function versionFromGitStatus(status: string | undefined): string {
	if (status === undefined) return "dev";
	const lines = status.split("\n").filter((line) => line !== "");
	const revision = lines.map((line) => /^# branch\.oid ([0-9a-f]{7})[0-9a-f]*$/.exec(line)?.[1]).find((oid) => oid !== undefined);
	if (revision === undefined) return "dev";
	return lines.some((line) => !line.startsWith("#")) ? `${revision}-dirty` : revision;
}

/** The BUILD_VERSION the build defined; empty in a run from source. */
export function buildStamp(): string {
	return typeof BUILD_VERSION === "string" ? BUILD_VERSION : "";
}

/** Where version came from, for doctor. A version equal to the build's stamp is the build's, whatever its shape. */
export function versionSource(version: string, stamp: string = buildStamp()): string {
	if (stamp !== "" && version === stamp) return "build";
	if (version === "dev") return "no BUILD_VERSION and no git checkout";
	return /^[0-9a-f]{7}(-dirty)?$/.test(version) ? "git checkout" : "build";
}

let resolved: string | undefined;

/** The version of this process, resolved once. */
export function processVersion(): string {
	resolved ??= resolveVersion({
		stamp: buildStamp(),
		gitStatus: () => gitStatusOf(process.argv[1]),
	});
	return resolved;
}

// One git run, at most once per process and only without a stamp. A compiled binary's entry is
// not a path on disk, so it never gets here with a directory.
function gitStatusOf(entry: string | undefined): string | undefined {
	if (entry === undefined || entry === "") return undefined;
	let dir = resolve(entry);
	try {
		if (!statSync(dir).isDirectory()) dir = dirname(dir);
	} catch {
		return undefined;
	}
	const run = spawnSync("git", ["-C", dir, "status", "--porcelain=v2", "--branch"], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		timeout: 1000,
		env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
	});
	return run.status === 0 ? run.stdout : undefined;
}
