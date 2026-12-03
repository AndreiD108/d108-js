import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "@andreid108/d108/clitest";
import { checkLines, findLogcheck } from "@andreid108/d108/contracttest";
import { exitCode, Failure } from "@andreid108/d108/failure";
import { runInProcess } from "@andreid108/d108/lifecycletest";
import { testEnv } from "@andreid108/d108/paths";
import { api, buildTree, serveApi } from "./app.ts";

function scratch<T>(fn: (env: Record<string, string>) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), "kitdemo-"));
	return fn(testEnv("KITDEMO", dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test.skipIf(findLogcheck() === undefined)("check passes logcheck [missing: logcheck]", () =>
	scratch(async (env) => {
		const result = await runCli(buildTree(), ["check"], { env });
		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.stdout)).toMatchObject({ greeting: "hello", secret: true, tracing: false });
		checkLines(result.raw);
	}),
);

test("fail exits with not_found's code", () =>
	scratch(async (env) => {
		const result = await runCli(buildTree(), ["fail"], { env });
		expect(result.exitCode).toBe(exitCode(new Failure("not_found", "x", "y")));
		expect(JSON.parse(result.stderr)).toMatchObject({ class: "not_found" });
	}),
);

test("the API answers and stops in process", () =>
	scratch(async (env) => {
		const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
		Object.assign(process.env, env);
		try {
			const result = await runInProcess(async (app) => {
				const server = await serveApi(app, { address: "127.0.0.1:0" });
				expect(await (await fetch(`${server.url}/v1/hello`)).json()).toEqual({ hello: "hello", runtime: "bun" });
				app.stop();
			});
			expect(result.exitCode).toBe(0);
			if (findLogcheck() !== undefined) checkLines(result.lines);
		} finally {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
		expect(await (await api("x").request("/v1/hello")).json()).toEqual({ hello: "x", runtime: "bun" });
	}),
);
