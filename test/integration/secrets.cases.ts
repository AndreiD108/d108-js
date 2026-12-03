// The store across processes: two child processes' first saves at once end with one key.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { addSection } from "../../src/doctor/doctor.ts";
import { KEY_FILE_NAME, openSecrets } from "../../src/secrets/secrets.ts";
import { withEnvAsync, withTempDir } from "../helpers.ts";
import type { Suite } from "../suite.ts";

const CHILD = fileURLToPath(new URL("./secrets-child.ts", import.meta.url));
const CHILD_DEADLINE_MS = 25_000;

function cleanEnv(): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...process.env };
	for (const name of Object.keys(env)) {
		if (name.startsWith("OTEL_") || name.startsWith("TRACE") || name.endsWith("_CONFIG_DIR")) delete env[name];
	}
	return env;
}

function runChild(env: Record<string, string>): Promise<number | null> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [CHILD], { env: { ...cleanEnv(), ...env }, stdio: ["ignore", "ignore", "inherit"] });
		const deadline = setTimeout(() => child.kill("SIGKILL"), CHILD_DEADLINE_MS);
		child.on("error", reject);
		child.on("exit", (code) => {
			clearTimeout(deadline);
			resolve(code);
		});
	});
}

export function cases({ describe, test, expect }: Suite): void {
	describe("first saves from two processes", () => {
		test("end with one key that opens the file", async () => {
			for (let round = 0; round < 8; round++) {
				await withTempDir(async (dir) => {
					const env = { SECRETS_CHILD_TEST_CONFIG_DIR: dir, SECRETS_CHILD_START: String(Date.now() + 400) };
					const codes = await Promise.all(["x", "xx"].map((value) => runChild({ ...env, SECRETS_CHILD_VALUE: value })));
					expect(codes).toEqual([0, 0]);
					expect(readFileSync(join(dir, KEY_FILE_NAME))).toHaveLength(32);
					try {
						const value = await withEnvAsync({ SECRETS_CHILD_TEST_CONFIG_DIR: dir }, () => openSecrets({ name: "secrets-child-test", prefix: "" }, "pp-k7q2m4x9wb").load("k"));
						expect(["x", "xx"]).toContain(value);
					} finally {
						addSection("secrets", () => [])();
					}
				});
			}
		}, 60_000);
	});
}
