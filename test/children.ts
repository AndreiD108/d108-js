// What integration cases that start child processes share: finding a binary on PATH, compiling
// an entry with bun build --compile, and an OTLP endpoint that accepts and never answers.
import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));

/** The first executable file called name in a PATH folder. */
export function onPath(name: string): string | undefined {
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (dir === "") continue;
		try {
			const path = join(dir, name);
			if (!statSync(path).isFile()) continue;
			accessSync(path, constants.X_OK);
			return path;
		} catch {
			// Not in this folder.
		}
	}
	return undefined;
}

/** Compiles entry with bun build --compile and the given flags into out; throws with Bun's stderr. */
export function compileWithBun(entry: string, out: string, flags: readonly string[] = []): string {
	const build = spawnSync(onPath("bun") as string, ["build", "--compile", ...flags, entry, "--outfile", out], { cwd: REPO, encoding: "utf8" });
	if (build.status !== 0) throw new Error(`bun build --compile failed: ${build.stderr}`);
	return out;
}

/** A server that accepts connections and never answers. */
export async function silentServer(): Promise<{ server: Server; endpoint: string; close: () => Promise<void> }> {
	const sockets: Socket[] = [];
	const server = createServer((socket) => sockets.push(socket));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return {
		server,
		endpoint: `http://127.0.0.1:${port}`,
		close: () => {
			for (const socket of sockets) socket.destroy();
			return new Promise((resolve) => server.close(() => resolve()));
		},
	};
}
