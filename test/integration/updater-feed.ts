// A local release feed for the updater's integration cases: one server answers GitHub's two
// release routes and redirects each asset to a second server on another port, as GitHub's
// storage host is another origin. Both run on node:http, so the cases run on Bun and Node.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { APP, localAsset, REPO, sha256 } from "../updater.ts";

export type Release = { tag: string; assets: Map<string, Buffer> };
export type Request = { server: "api" | "storage"; path: string; auth: string | undefined };

export type FeedOptions = {
	/** The token the API wants; without it every route is 404, as for a private repo. */
	token?: string;
	/** An asset whose download stops after half its bytes, the connection cut. */
	cut?: string;
	/** An asset whose download waits until the promise settles. */
	hold?: { name: string; until: Promise<void> };
};

export type LocalFeed = { api: string; requests: Request[]; close: () => Promise<void> };

/** Serves releases, the first being the latest. */
export async function startFeed(releases: Release[], options: FeedOptions = {}): Promise<LocalFeed> {
	const requests: Request[] = [];
	const byTag = new Map(releases.map((r) => [r.tag, r]));
	const storage = await listen((req, res) => {
		requests.push({ server: "storage", path: req.url ?? "", auth: req.headers.authorization });
		const [, tag, name] = (req.url ?? "").split("/");
		const body = byTag.get(tag ?? "")?.assets.get(decodeURIComponent(name ?? ""));
		if (body === undefined) return void res.writeHead(404).end();
		if (options.hold !== undefined && decodeURIComponent(name ?? "") === options.hold.name) {
			void options.hold.until.then(() => res.writeHead(200, { "content-length": body.byteLength }).end(body));
			return;
		}
		res.writeHead(200, { "content-length": body.byteLength, "content-type": "application/octet-stream" });
		if (name === options.cut) {
			res.write(body.subarray(0, Math.floor(body.byteLength / 2)), () => res.destroy());
			return;
		}
		res.end(body);
	});
	const storageUrl = urlOf(storage);
	const api = await listen((req, res) => {
		const path = req.url ?? "";
		requests.push({ server: "api", path, auth: req.headers.authorization });
		if (options.token !== undefined && req.headers.authorization !== `Bearer ${options.token}`) return json(res, 404, { message: "Not Found" });
		const prefix = `/repos/${REPO}/releases/`;
		if (path.startsWith(`${prefix}assets/`)) {
			res.writeHead(302, { location: `${storageUrl}/${path.slice(`${prefix}assets/`.length)}` }).end();
			return;
		}
		const rel = path === `${prefix}latest` ? releases[0] : byTag.get(decodeURIComponent(path.slice(`${prefix}tags/`.length)));
		if (rel === undefined) return json(res, 404, { message: "Not Found" });
		const apiUrl = urlOf(api);
		json(res, 200, {
			tag_name: rel.tag,
			assets: [...rel.assets].map(([name, body]) => ({
				name,
				url: `${apiUrl}${prefix}assets/${rel.tag}/${encodeURIComponent(name)}`,
				size: body.byteLength,
			})),
		});
	});
	return {
		api: urlOf(api),
		requests,
		close: async () => {
			for (const s of [api, storage]) {
				s.closeAllConnections();
				await new Promise((resolve) => s.close(resolve));
			}
		},
	};
}

/**
 * A release as the house release script makes it: <app>_<tag>_<os>_<arch>.tar.gz holding the
 * binary (a script that prints its tag) and a resources file, plus SHA256SUMS. binary false
 * leaves the binary out; garbage replaces the tarball with bytes tar cannot read.
 */
export function makeRelease(work: string, tag: string, options: { binary?: boolean; garbage?: boolean } = {}): Release {
	const dir = join(work, `pkg-${tag}`);
	mkdirSync(join(dir, "resources"), { recursive: true });
	writeFileSync(join(dir, "resources", "app.txt"), `resources of ${tag}\n`);
	const files = ["resources"];
	if (options.binary !== false) {
		writeFileSync(join(dir, APP), `#!/bin/sh\necho ${tag}\n`);
		chmodSync(join(dir, APP), 0o755);
		files.push(APP);
	}
	const name = localAsset(tag);
	const tarball = join(work, name);
	execFileSync("tar", ["-czf", tarball, "-C", dir, ...files]);
	const body = options.garbage === true ? Buffer.from("not a tarball at all") : readFileSync(tarball);
	const install = Buffer.from("#!/bin/sh\n");
	const sums = `${sha256(install)}  install.sh\n${sha256(body)}  ${name}\n`;
	return {
		tag,
		assets: new Map([
			[name, body],
			["install.sh", install],
			["SHA256SUMS", Buffer.from(sums)],
		]),
	};
}

function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<Server> {
	const server = createServer(handler);
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

function urlOf(server: Server): string {
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function json(res: ServerResponse, status: number, body: unknown): void {
	const text = JSON.stringify(body);
	res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) }).end(text);
}
