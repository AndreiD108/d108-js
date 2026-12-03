// The release feed: GitHub's releases API, or a server that answers the same two routes. Every
// call sends the token only to the API; an asset's download follows GitHub's redirect.
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { Failure } from "../failure/failure.ts";
import { isTag } from "./layout.ts";

/** The asset names a release holds, in the form the house release script writes. */
export function assetName(app: string, tag: string, platform: string, arch: string): string {
	const os = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : undefined;
	const cpu = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : undefined;
	if (os === undefined || cpu === undefined) {
		throw new Failure("not_found", `no release is built for ${platform} ${arch}`, "run the app on Linux or macOS, amd64 or arm64", {
			details: { platform, arch },
		});
	}
	return `${app}_${tag}_${os}_${cpu}.tar.gz`;
}

export const SUMS_NAME = "SHA256SUMS";
/** SHA256SUMS lists a few files; a bigger answer is not one. */
export const MAX_SUMS_BYTES = 64 * 1024;

export type Asset = { name: string; url: string; size: number };
export type Release = { tag: string; assets: Asset[] };

export type Feed = {
	api: string;
	repo: string;
	token: string | undefined;
	userAgent: string;
	fetch: typeof fetch;
};

/** Reads the latest release, or the one tagged tag. */
export async function readRelease(feed: Feed, tag: string | undefined, signal: AbortSignal | undefined): Promise<Release> {
	const path = tag === undefined ? "releases/latest" : `releases/tags/${encodeURIComponent(tag)}`;
	const url = `${feed.api}/repos/${feed.repo}/${path}`;
	const res = await call(feed, url, "application/vnd.github+json", signal);
	if (!res.ok) throw await statusFailure(feed, res, tag);
	let body: unknown;
	try {
		body = await res.json();
	} catch (error) {
		throw new Failure("remote", "the release feed answered with something that is not JSON", "rerun later; if it repeats, check the feed address", {
			details: { url },
			cause: error,
		});
	}
	return parseRelease(body, url);
}

export function parseRelease(body: unknown, url: string): Release {
	const bad = (what: string) =>
		new Failure("remote", `the release feed answered without ${what}`, "rerun later; if it repeats, check the feed address", { details: { url } });
	if (typeof body !== "object" || body === null) throw bad("a release object");
	const { tag_name: tag, assets } = body as { tag_name?: unknown; assets?: unknown };
	if (typeof tag !== "string" || !isTag(tag)) throw bad("a vX.Y.Z tag_name");
	if (!Array.isArray(assets)) throw bad("an assets list");
	const list: Asset[] = [];
	for (const a of assets as unknown[]) {
		const { name, url: assetUrl, size } = (a ?? {}) as { name?: unknown; url?: unknown; size?: unknown };
		if (typeof name === "string" && typeof assetUrl === "string" && typeof size === "number") list.push({ name, url: assetUrl, size });
	}
	return { tag, assets: list };
}

export function findAsset(release: Release, name: string): Asset {
	const asset = release.assets.find((a) => a.name === name);
	if (asset === undefined) {
		throw new Failure("not_found", `release ${release.tag} has no asset ${name}`, "wait for the release build to finish, or name another version", {
			details: { version: release.tag, asset: name },
		});
	}
	return asset;
}

/** Reads SHA256SUMS and returns the hex digest it gives name; it is missing or listed twice: a Failure. */
export async function expectedDigest(feed: Feed, release: Release, name: string, signal: AbortSignal | undefined): Promise<string> {
	const sums = findAsset(release, SUMS_NAME);
	const res = await call(feed, sums.url, "application/octet-stream", signal);
	if (!res.ok) throw await statusFailure(feed, res, release.tag);
	const text = await res.text();
	if (text.length > MAX_SUMS_BYTES) {
		throw new Failure("remote", `${SUMS_NAME} of ${release.tag} is larger than ${MAX_SUMS_BYTES} bytes`, "check the release's assets", {
			details: { version: release.tag },
		});
	}
	const digests = text
		.split("\n")
		.map((line) => /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim()))
		.filter((m) => m !== null && m[2] === name)
		.map((m) => (m as RegExpExecArray)[1] as string);
	if (digests.length !== 1) {
		throw new Failure("remote", `${SUMS_NAME} of ${release.tag} lists ${name} ${digests.length} times, not once`, "check the release's assets; nothing was changed", {
			details: { version: release.tag, asset: name },
		});
	}
	return digests[0] as string;
}

/** Writes the asset to file (created, never replaced) and returns its SHA-256 in hex. */
export async function download(feed: Feed, asset: Asset, file: string, signal: AbortSignal | undefined): Promise<string> {
	const res = await call(feed, asset.url, "application/octet-stream", signal);
	if (!res.ok || res.body === null) throw await statusFailure(feed, res, undefined);
	const hash = createHash("sha256");
	const out = await open(file, "wx", 0o600);
	let size = 0;
	try {
		for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
			hash.update(chunk);
			size += chunk.byteLength;
			for (let at = 0; at < chunk.byteLength; ) at += (await out.write(chunk, at)).bytesWritten;
		}
	} catch (error) {
		throw remoteFailure(error, asset.url);
	} finally {
		await out.close();
	}
	if (size !== asset.size) {
		throw new Failure("remote", `${asset.name} ended after ${size} of ${asset.size} bytes`, "rerun the update", {
			details: { asset: asset.name, received: size, size: asset.size },
		});
	}
	return hash.digest("hex");
}

const MAX_REDIRECTS = 5;

// Redirects are followed here, not by fetch, so the token goes to the feed's own address only and
// never to the storage host an asset redirects to.
async function call(feed: Feed, url: string, accept: string, signal: AbortSignal | undefined): Promise<Response> {
	let next = url;
	for (let hop = 0; ; hop++) {
		const headers: Record<string, string> = { Accept: accept, "User-Agent": feed.userAgent, "X-GitHub-Api-Version": "2022-11-28" };
		if (feed.token !== undefined && hop === 0 && url.startsWith(`${feed.api}/`)) headers.Authorization = `Bearer ${feed.token}`;
		let res: Response;
		try {
			res = await feed.fetch(next, { headers, signal, redirect: "manual" });
		} catch (error) {
			throw remoteFailure(error, next);
		}
		const location = res.headers.get("location");
		if (res.status < 300 || res.status > 399 || location === null) return res;
		await res.body?.cancel().catch(() => {});
		if (hop === MAX_REDIRECTS) {
			throw new Failure("remote", `the release feed redirected more than ${MAX_REDIRECTS} times`, "rerun later", { details: { url } });
		}
		next = new URL(location, next).toString();
	}
}

function remoteFailure(thrown: unknown, url: string): Failure {
	const name = (thrown as { name?: unknown } | null)?.name;
	if (name === "AbortError" || name === "TimeoutError") return thrown as Failure;
	return new Failure("remote", "the release feed cannot be reached", "check the network and rerun", {
		details: { url, cause: thrown instanceof Error ? thrown.message : String(thrown) },
		cause: thrown,
	});
}

async function statusFailure(feed: Feed, res: Response, tag: string | undefined): Promise<Failure> {
	await res.body?.cancel().catch(() => {});
	const details = { url: res.url, status: res.status };
	if (res.status === 404) {
		const what = tag === undefined ? `${feed.repo} has no release` : `${feed.repo} has no release ${tag}`;
		const next =
			feed.token === undefined
				? "a private repo's releases need the secret github_token in the app's store, a token with read access to the repo"
				: "check the version, and that the token can read the repo";
		return new Failure("not_found", what, next, { details });
	}
	if (res.status === 401) {
		return new Failure("auth", "the release feed refused the token", "replace the secret github_token with a token that can read the repo", {
			details,
		});
	}
	const remaining = res.headers.get("x-ratelimit-remaining");
	if (res.status === 429 || (res.status === 403 && remaining === "0")) {
		const reset = Number(res.headers.get("x-ratelimit-reset"));
		const at = Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toISOString() : "later";
		return new Failure("remote", "the release feed's rate limit is used up", `rerun after ${at}`, { details: { ...details, reset_at: at } });
	}
	if (res.status === 403) {
		return new Failure("permission", "the release feed refused the request", "check that the token can read the repo", { details });
	}
	return new Failure("remote", `the release feed answered ${res.status}`, "rerun later", { details });
}
