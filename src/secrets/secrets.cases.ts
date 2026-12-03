import { chmodSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withEnvAsync, withTempDir, rejection } from "../../test/helpers.ts";
import type { Suite } from "../../test/suite.ts";
import { type Dial, replaceDial } from "../doctor/agentprobe.ts";
import { addSection, buildReport } from "../doctor/doctor.ts";
import { classOf, type Failure } from "../failure/failure.ts";
import type { Identity } from "../identity/identity.ts";
import { FormatError, OpenError } from "./crypto.ts";
import { type MachineId, normalize, replaceMachineReader, SOURCE_LINUX, SOURCE_MACOS } from "./machine.ts";
import { FILE_NAME, KEY_FILE_NAME, openSecrets } from "./secrets.ts";

const id: Identity = { name: "sample-tool", version: "dev", instanceId: "01ARZ3NDEKTSV4RRFFQ69G5FAV", pid: 1, prefix: "" };
const PEPPER = "pp-k7q2m4x9wb";
const MACHINE_A: MachineId = { source: SOURCE_LINUX, value: "machine-a" };

/** Runs body with its own Config folder and machine A; the secrets section is gone after it. */
async function withStore(body: (dir: string) => Promise<void>): Promise<void> {
	await withTempDir(async (dir) => {
		const restore = replaceMachineReader(() => MACHINE_A);
		try {
			await withEnvAsync({ SAMPLE_TOOL_CONFIG_DIR: dir }, () => body(dir));
		} finally {
			restore();
			addSection("secrets", () => [])();
		}
	});
}

function onMachine(m: MachineId): () => void {
	return replaceMachineReader(() => m);
}

const refused: Dial = () => Promise.reject(new Error("connection refused"));

async function section(): Promise<Record<string, { value: string; note?: string }>> {
	const restore = replaceDial(refused);
	try {
		const found = (await buildReport(id)).sections.find((s) => s.name === "secrets");
		return Object.fromEntries((found?.items ?? []).map((it) => [it.key, it]));
	} finally {
		restore();
	}
}

export function cases({ describe, test, expect }: Suite): void {
	describe("secrets store", () => {
		test("round trip: values, sorted names, 0600 files, nothing in clear, a second store reads it", async () => {
			await withStore(async (dir) => {
				const s = openSecrets(id, PEPPER);
				await s.save("token", "t-1");
				await s.save("other", "o-1");
				await s.save("token", "t-2");
				expect([await s.load("token"), await s.load("other")]).toEqual(["t-2", "o-1"]);
				expect(await s.names()).toEqual(["other", "token"]);
				for (const f of [FILE_NAME, KEY_FILE_NAME]) expect([f, statSync(join(dir, f)).mode & 0o777]).toEqual([f, 0o600]);
				const data = readFileSync(join(dir, FILE_NAME), "utf8");
				expect(data).not.toContain("t-2");
				expect(data).not.toContain("token");
				expect(Object.keys(JSON.parse(data))).toEqual(["version", "kdf", "cipher", "machine_id_source", "nonce", "ciphertext"]);
				expect(data.endsWith("}\n")).toBe(true);
				expect(await openSecrets(id, PEPPER).load("other")).toBe("o-1");
			});
		});

		test("the folder is made 0700 on the first save", async () => {
			await withTempDir(async (root) => {
				const dir = join(root, "config");
				const restore = onMachine(MACHINE_A);
				try {
					await withEnvAsync({ SAMPLE_TOOL_CONFIG_DIR: dir }, () => openSecrets(id, PEPPER).save("k", "v"));
					expect(statSync(dir).mode & 0o777).toBe(0o700);
				} finally {
					restore();
					addSection("secrets", () => [])();
				}
			});
		});

		test("delete, unknown names, an empty name, odd names", async () => {
			await withStore(async () => {
				const s = openSecrets(id, PEPPER);
				expect(classOf(await rejection(s.load("none")))).toBe("not_found");
				await s.delete("none");
				await s.save("a", "1");
				await s.delete("a");
				await s.delete("a");
				expect(classOf(await rejection(s.load("a")))).toBe("not_found");
				expect(await s.names()).toEqual([]);
				expect(classOf(await rejection(s.save("", "x")))).toBe("usage");
				await s.save("__proto__", "p");
				await s.save("constructor", "c");
				expect([await s.load("__proto__"), await s.load("constructor")]).toEqual(["p", "c"]);
				expect(await openSecrets(id, PEPPER).names()).toEqual(["__proto__", "constructor"]);
			});
		});

		test("another machine, another platform, a lost key file: auth for load and save", async () => {
			await withStore(async (dir) => {
				await openSecrets(id, PEPPER).save("token", "t");
				for (const m of [
					{ source: SOURCE_LINUX, value: "machine-b" },
					{ source: SOURCE_MACOS, value: "machine-a" },
				]) {
					const restore = onMachine(m);
					try {
						const s = openSecrets(id, PEPPER);
						const failure = (await rejection(s.load("token"))) as Failure;
						expect([m.source, failure.class]).toEqual([m.source, "auth"]);
						expect(failure.message).toContain("cannot be read on this machine");
						expect(failure.nextStep).toBe("enter the secrets again");
						if (m.source === SOURCE_MACOS) expect(failure.message).toContain("made on linux-machine-id, this is macos-ioplatformuuid");
						expect(classOf(await rejection(s.save("token", "t2")))).toBe("auth");
					} finally {
						restore();
					}
				}
				rmSync(join(dir, KEY_FILE_NAME));
				const failure = (await rejection(openSecrets(id, PEPPER).load("token"))) as Failure;
				expect([failure.class, failure.message.includes("the key file is missing")]).toEqual(["auth", true]);
			});
		});

		test("any pepper works with itself", async () => {
			for (const p of [PEPPER, "github.com/someone/public-tool", "", "ü \0 two\nlines"]) {
				await withStore(async () => {
					await openSecrets(id, p).save("token", "t");
					expect([p, await openSecrets(id, p).load("token")]).toEqual([p, "t"]);
				});
			}
		});

		test("another pepper is auth for load and save", async () => {
			await withStore(async (dir) => {
				await openSecrets(id, "pp-aaaaaaaaaa").save("token", "t");
				const before = readFileSync(join(dir, FILE_NAME), "utf8");
				for (const other of ["pp-bbbbbbbbbb", "", "pp-aaaaaaaaaa\0"]) {
					const s = openSecrets(id, other);
					expect([other, classOf(await rejection(s.load("token")))]).toEqual([other, "auth"]);
					expect([other, classOf(await rejection(s.save("token", "t2")))]).toEqual([other, "auth"]);
					expect([other, classOf(await rejection(s.delete("token")))]).toEqual([other, "auth"]);
				}
				expect(readFileSync(join(dir, FILE_NAME), "utf8")).toBe(before);
				expect(await openSecrets(id, "pp-aaaaaaaaaa").load("token")).toBe("t");
			});
		});

		test("a damaged file is auth, with the format error as the cause", async () => {
			await withStore(async (dir) => {
				const s = openSecrets(id, PEPPER);
				await s.save("token", "t");
				const path = join(dir, FILE_NAME);
				const head = `"kdf":"hkdf-sha256","cipher":"aes-256-gcm","machine_id_source":"linux-machine-id"`;
				const table: [string, string][] = [
					["not json", "{"],
					["not an object", "[1]"],
					["another version", `{"version":2,${head},"nonce":"AAAAAAAAAAAAAAAA","ciphertext":"AA=="}`],
					["a version as text", `{"version":"1",${head},"nonce":"AAAAAAAAAAAAAAAA","ciphertext":"AA=="}`],
					["a bad nonce", `{"version":1,${head},"nonce":"AA==","ciphertext":"AA=="}`],
					["a nonce that is not base64", `{"version":1,${head},"nonce":"AAAAAAAAAAAAAAA!","ciphertext":"AA=="}`],
					["a ciphertext that is not base64", `{"version":1,${head},"nonce":"AAAAAAAAAAAAAAAA","ciphertext":"A"}`],
				];
				for (const [name, content] of table) {
					writeFileSync(path, content);
					const failure = (await rejection(s.load("token"))) as Failure;
					expect([name, failure.class, failure.cause instanceof FormatError]).toEqual([name, "auth", true]);
				}
			});
		});

		test("a changed ciphertext, a short one and a short key file are auth, with the open error as the cause", async () => {
			await withStore(async (dir) => {
				const path = join(dir, FILE_NAME);
				await openSecrets(id, PEPPER).save("token", "t");
				const env = JSON.parse(readFileSync(path, "utf8"));
				const sealed = Buffer.from(env.ciphertext, "base64");
				sealed[0] = (sealed[0] as number) ^ 1;
				const cases: [string, string][] = [
					["changed", JSON.stringify({ ...env, ciphertext: sealed.toString("base64") })],
					["short", JSON.stringify({ ...env, ciphertext: "AAAA" })],
				];
				for (const [name, content] of cases) {
					writeFileSync(path, content);
					const failure = (await rejection(openSecrets(id, PEPPER).load("token"))) as Failure;
					expect([name, failure.class, failure.cause instanceof OpenError]).toEqual([name, "auth", true]);
				}
				writeFileSync(path, `${JSON.stringify(env)}\n`);
				writeFileSync(join(dir, KEY_FILE_NAME), Buffer.alloc(16));
				const failure = (await rejection(openSecrets(id, PEPPER).load("token"))) as Failure;
				expect([failure.class, failure.message]).toEqual(["auth", `stored secrets cannot be read on this machine (${path}): the key file holds 16 bytes, not 32`]);
			});
		});

		test("saves on one store run one at a time: none is lost", async () => {
			await withStore(async () => {
				const s = openSecrets(id, PEPPER);
				await Promise.all(Array.from({ length: 20 }, (_, i) => s.save(`k${i}`, "ab".repeat(i + 1))));
				expect(await s.names()).toHaveLength(20);
				expect(await s.load("k19")).toBe("ab".repeat(20));
			});
		});

		test("two stores' first saves at once end with one key that opens the file", async () => {
			for (let round = 0; round < 10; round++) {
				await withStore(async () => {
					const [a, b] = [openSecrets(id, PEPPER), openSecrets(id, PEPPER)];
					await Promise.all([a.save("k", "x"), b.save("k", "xx")]);
					expect(["x", "xx"]).toContain(await openSecrets(id, PEPPER).load("k"));
				});
			}
		});

		test.skipIf(process.getuid?.() === 0)("a first save that fails leaves no file behind", async () => {
			await withStore(async (dir) => {
				chmodSync(dir, 0o500);
				try {
					expect(classOf(await rejection(openSecrets(id, PEPPER).save("k", "v")))).toBe("permission");
					expect(readdirSync(dir)).toEqual([]);
				} finally {
					chmodSync(dir, 0o700);
				}
			});
		});

		test("a machine id that cannot be read is internal", async () => {
			await withStore(async () => {
				const restore = replaceMachineReader(() => {
					throw new Error("no machine id here");
				});
				try {
					const failure = (await rejection(openSecrets(id, PEPPER).load("k"))) as Failure;
					expect([failure.class, failure.message]).toEqual(["internal", "cannot read the machine id: no machine id here"]);
				} finally {
					restore();
				}
			});
		});

		test("the machine id is trimmed of whitespace and NUL bytes; an empty one throws", () => {
			expect(normalize(" \0abc\0\n")).toBe("abc");
			expect(() => normalize(" \0\n")).toThrow("the machine id is empty");
		});

		test("doctor section secrets: none, then names only, then the error with its next step", async () => {
			await withStore(async () => {
				const s = openSecrets(id, PEPPER);
				expect(await section()).toEqual({ stored: { key: "stored", value: "none" } } as never);
				await s.save("token", "t-secret");
				const got = await section();
				expect(got).toEqual({ token: { key: "token", value: "stored" } } as never);
				const restore = onMachine({ source: SOURCE_LINUX, value: "machine-b" });
				try {
					const error = (await section()).error;
					expect([error?.note, error?.value.includes("cannot be read on this machine")]).toEqual(["enter the secrets again", true]);
				} finally {
					restore();
				}
			});
		});

		test("the contract's envelope opens with its recorded inputs", async () => {
			const fx = JSON.parse(readFileSync(new URL("../../contract/secrets.json", import.meta.url), "utf8"));
			await withStore(async (dir) => {
				writeFileSync(join(dir, KEY_FILE_NAME), Buffer.from(fx.key_file, "base64"), { mode: 0o600 });
				writeFileSync(join(dir, FILE_NAME), fx.envelope, { mode: 0o600 });
				const restore = onMachine({ source: fx.machine_id_source, value: fx.machine_id });
				try {
					expect(fx.pepper).not.toBe("");
					const s = openSecrets(id, fx.pepper);
					const got: Record<string, string> = {};
					for (const name of Object.keys(fx.values)) got[name] = await s.load(name);
					expect(got).toEqual(fx.values);
					expect(Object.keys(fx.values).length).toBeGreaterThan(1);
				} finally {
					restore();
				}
			});
		});
	});
}
