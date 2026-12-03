// listenSocket and the client checks on real Unix sockets in short temp folders: modes, stale and
// live sockets, two and three daemons at once, the start lock, another owner, long paths, no daemon.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Failure, type FailureClass } from "../../src/failure/failure.ts";
import { maxPathBytes, replaceOwner, uid } from "../../src/socket/check.ts";
import { type Closer, checkSocket, dialSocket, listenSocket, socketPath } from "../../src/socket/socket.ts";
import type { Suite } from "../suite.ts";

/** A socket path under a short temp folder (sun_path is 108 bytes); body gets it, the folder is removed after. */
async function withSock(body: (path: string) => Promise<void>): Promise<void> {
	const base = mkdtempSync(join(tmpdir(), "d108-sk-"));
	try {
		await body(socketPath(join(base, "app"), "app"));
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
}

/** A net server bound on the path listenSocket hands over; its closer closes it. */
function netListen(servers: Server[] = []): (path: string) => Promise<Closer> {
	return (path) =>
		new Promise((resolve, reject) => {
			const server = createServer((conn) => conn.end());
			servers.push(server);
			server.once("error", reject);
			server.listen(path, () => resolve(() => new Promise<void>((done) => server.close(() => done()))));
		});
}

function plainServer(path: string): Promise<Server> {
	return new Promise((resolve, reject) => {
		const server = createServer((conn) => conn.end());
		server.once("error", reject);
		server.listen(path, () => resolve(server));
	});
}

/** Leaves a socket file at path that nobody answers on: a hard link to a socket whose server then closes. */
async function staleSocket(path: string): Promise<void> {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const live = `${path}.live`;
	const server = await plainServer(live);
	linkSync(live, path);
	await new Promise<void>((done) => server.close(() => done()));
	rmSync(live, { force: true });
}

async function classOfRejection(promise: Promise<unknown>): Promise<FailureClass | string> {
	try {
		await promise;
	} catch (error) {
		return error instanceof Failure ? error.class : `not a Failure: ${String(error)}`;
	}
	return "no error";
}

function classOfThrow(body: () => void): FailureClass | string {
	try {
		body();
	} catch (error) {
		return error instanceof Failure ? error.class : `not a Failure: ${String(error)}`;
	}
	return "no error";
}

/** Makes files named name look owned by another user while body runs. */
async function asOtherOwner(name: string, body: () => Promise<void>): Promise<void> {
	const restore = replaceOwner((st, path) => (basename(path) === name ? uid() + 1 : st.uid));
	try {
		await body();
	} finally {
		restore();
	}
}

function exists(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

export function cases({ describe, test, expect }: Suite): void {
	describe("listenSocket", () => {
		test("directory 0700, socket 0600; close removes the file and a second listen works", () =>
			withSock(async (path) => {
				const close = await listenSocket(path, netListen());
				expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
				const st = lstatSync(path);
				expect([st.isSocket(), st.mode & 0o777]).toEqual([true, 0o600]);
				await close();
				expect(exists(path)).toBe(false);
				await (await listenSocket(path, netListen()))();
			}));

		test("an owned directory with a wider mode is narrowed to 0700", () =>
			withSock(async (path) => {
				mkdirSync(dirname(path), { recursive: true });
				chmodSync(dirname(path), 0o755);
				await (await listenSocket(path, netListen()))();
				expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
			}));

		test("a stale socket is replaced and the new one answers", () =>
			withSock(async (path) => {
				await staleSocket(path);
				const close = await listenSocket(path, netListen());
				try {
					(await dialSocket(path, "start")).destroy();
				} finally {
					await close();
				}
			}));

		test("a live socket is refused and kept, also while the daemon is this library's", () =>
			withSock(async (path) => {
				mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
				const other = await plainServer(path);
				try {
					expect(await classOfRejection(listenSocket(path, netListen()))).toBe("conflict");
					expect(exists(path)).toBe(true);
				} finally {
					await new Promise<void>((done) => other.close(() => done()));
				}
				const close = await listenSocket(path, netListen());
				try {
					expect(await classOfRejection(listenSocket(path, netListen()))).toBe("conflict");
				} finally {
					await close();
				}
			}));

		test("two daemons starting at once on a stale socket: one listens, the other is refused", () =>
			withSock(async (path) => {
				await staleSocket(path);
				const results = await Promise.allSettled([listenSocket(path, netListen()), listenSocket(path, netListen())]);
				const won = results.filter((r) => r.status === "fulfilled");
				const lost = results.filter((r) => r.status === "rejected");
				expect([won.length, lost.length]).toEqual([1, 1]);
				expect(lost[0]?.status === "rejected" && lost[0].reason instanceof Failure && lost[0].reason.class).toBe("conflict");
				try {
					(await dialSocket(path, "start")).destroy();
				} finally {
					if (won[0]?.status === "fulfilled") await won[0].value();
				}
			}));

		test("three starts at once on a stale socket: one listens, two are refused, no lock is left", () =>
			withSock(async (path) => {
				await staleSocket(path);
				const results = await Promise.allSettled([1, 2, 3].map(() => listenSocket(path, netListen())));
				const won = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
				const lost = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
				expect([won.length, lost.map((e) => e instanceof Failure && e.class)]).toEqual([1, ["conflict", "conflict"]]);
				expect(existsSync(`${path}.lock`)).toBe(false);
				try {
					(await dialSocket(path, "start")).destroy();
				} finally {
					await won[0]?.();
				}
			}));

		test("a start waits while a live process holds the lock, and breaks a dead holder's lock", () =>
			withSock(async (path) => {
				mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
				writeFileSync(`${path}.lock`, String(process.pid));
				const started = performance.now();
				setTimeout(() => rmSync(`${path}.lock`), 150);
				await (await listenSocket(path, netListen()))();
				expect(performance.now() - started).toBeGreaterThanOrEqual(140);
				const dead = spawnSync(process.execPath, ["-e", ""]).pid;
				writeFileSync(`${path}.lock`, String(dead));
				await (await listenSocket(path, netListen()))();
				expect(existsSync(`${path}.lock`)).toBe(false);
			}));

		test("a file that is not a socket is refused and kept", () =>
			withSock(async (path) => {
				mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
				writeFileSync(path, "x", { mode: 0o600 });
				expect(await classOfRejection(listenSocket(path, netListen()))).toBe("conflict");
				expect(lstatSync(path).isFile()).toBe(true);
			}));

		test("another user's socket or directory is refused; a symlinked directory too", async () => {
			await withSock(async (path) => {
				await staleSocket(path);
				await asOtherOwner(basename(path), async () => {
					expect(await classOfRejection(listenSocket(path, netListen()))).toBe("permission");
				});
				expect(exists(path)).toBe(true);
			});
			await withSock(async (path) => {
				await asOtherOwner(basename(dirname(path)), async () => {
					expect(await classOfRejection(listenSocket(path, netListen()))).toBe("permission");
				});
			});
			await withSock(async (path) => {
				const target = join(dirname(dirname(path)), "elsewhere");
				mkdirSync(target, { mode: 0o700 });
				symlinkSync(target, dirname(path));
				expect(await classOfRejection(listenSocket(path, netListen()))).toBe("conflict");
			});
		});

		test("a path past sun_path is a usage failure and makes no directory", () =>
			withSock(async (base) => {
				const path = join(dirname(base), "a".repeat(maxPathBytes()), "app.sock");
				expect(await classOfRejection(listenSocket(path, netListen()))).toBe("usage");
				expect(exists(dirname(path))).toBe(false);
			}));
	});

	describe("dialSocket and checkSocket", () => {
		test("another user's socket or directory is a permission failure", async () => {
			for (const pick of [basename, (p: string) => basename(dirname(p))]) {
				await withSock(async (path) => {
					const close = await listenSocket(path, netListen());
					try {
						await asOtherOwner(pick(path), async () => {
							expect(await classOfRejection(dialSocket(path, "start"))).toBe("permission");
						});
					} finally {
						await close();
					}
				});
			}
		});

		test("the user's own symlink to a socket is a conflict", () =>
			withSock(async (target) => {
				const close = await listenSocket(target, netListen());
				try {
					await withSock(async (path) => {
						mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
						symlinkSync(target, path);
						expect(classOfThrow(() => checkSocket(path, "start"))).toBe("conflict");
					});
				} finally {
					await close();
				}
			}));

		test("no directory, no socket or a stale socket: remote, and the next step names the start command", async () => {
			const setups: [string, (path: string) => Promise<void>][] = [
				["no directory", async () => {}],
				["no socket", async (path) => void mkdirSync(dirname(path), { recursive: true, mode: 0o700 })],
				["stale socket", staleSocket],
			];
			for (const [name, setup] of setups) {
				await withSock(async (path) => {
					await setup(path);
					let caught: unknown;
					try {
						await dialSocket(path, "myapp service start");
					} catch (error) {
						caught = error;
					}
					expect([name, caught instanceof Failure && caught.class, caught instanceof Failure && caught.nextStep]).toEqual([
						name,
						"remote",
						"start it: myapp service start",
					]);
				});
			}
		});

		test("an aborted signal rejects with its reason", () =>
			withSock(async (path) => {
				const close = await listenSocket(path, netListen());
				try {
					const controller = new AbortController();
					controller.abort(new Error("gave up"));
					let caught: unknown;
					try {
						await dialSocket(path, "start", { signal: controller.signal });
					} catch (error) {
						caught = error;
					}
					expect(caught instanceof Error && caught.message).toBe("gave up");
				} finally {
					await close();
				}
			}));
	});
}
