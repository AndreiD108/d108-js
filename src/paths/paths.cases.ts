import { withEnv } from "../../test/helpers.ts";
import type { Suite } from "../../test/suite.ts";
import { createIdentity } from "../identity/identity.ts";
import { tracingEnabled } from "../tracing/tracing.ts";
import { pathsFor, testEnv } from "./paths.ts";
import { type Paths, resolvePaths } from "./resolve.ts";

function fake(platform: string, env: Record<string, string> = {}): Paths {
	return resolvePaths({ app: "myapp", prefix: "MYAPP_", platform, home: "/home/u", env, uid: 1000 });
}

export function cases({ describe, test, expect }: Suite): void {
	describe("paths", () => {
		test("Linux defaults", () => {
			expect(fake("linux")).toEqual({
				config: "/home/u/.config/myapp",
				data: "/home/u/.local/share/myapp",
				state: "/home/u/.local/state/myapp",
				logs: "/home/u/.local/state/myapp/logs",
				cache: "/home/u/.cache/myapp",
				runtime: "/tmp/myapp-1000",
			});
		});

		test("macOS defaults", () => {
			expect(fake("darwin")).toEqual({
				config: "/home/u/Library/Application Support/myapp/config",
				data: "/home/u/Library/Application Support/myapp/data",
				state: "/home/u/Library/Application Support/myapp/state",
				logs: "/home/u/Library/Logs/myapp",
				cache: "/home/u/Library/Caches/myapp",
				runtime: "/tmp/myapp-1000",
			});
		});

		test("the app variable, then the XDG variable, then the default", () => {
			const env: Record<string, string> = {
				MYAPP_CONFIG_DIR: "/cfg",
				XDG_CONFIG_HOME: "/xdg/config",
				XDG_STATE_HOME: "/xdg/state",
				XDG_RUNTIME_DIR: "/run/user/1000",
				TMPDIR: "/var/tmp",
				MYAPP_DATA_DIR: "",
			};
			const linux = fake("linux", env);
			expect(linux.config).toBe("/cfg");
			expect(linux.state).toBe("/xdg/state/myapp");
			expect(linux.logs).toBe("/xdg/state/myapp/logs");
			expect(linux.runtime).toBe("/run/user/1000/myapp");
			expect(linux.data).toBe("/home/u/.local/share/myapp");

			env.MYAPP_LOGS_DIR = "/var/log/myapp";
			const mac = fake("darwin", env);
			expect(mac.logs).toBe("/var/log/myapp");
			expect(mac.runtime).toBe("/var/tmp/myapp");
			expect(mac.state).toBe("/xdg/state/myapp");
		});

		test("pathsFor reads the process environment", () => {
			withEnv({ HOME: "/home/x", MY_TOOL_DATA_DIR: "/srv/data", MT_DATA_DIR: undefined }, () => {
				expect(pathsFor("my-tool").data).toBe("/srv/data");
				expect(pathsFor("my-tool", { prefix: "MT" }).data).not.toBe("/srv/data");
			});
		});

		test("testEnv puts every directory under dir", () => {
			const env = testEnv("MY_TOOL", "/tmp/x");
			expect(Object.entries(env)).toEqual([
				["MY_TOOL_CONFIG_DIR", "/tmp/x/config"],
				["MY_TOOL_DATA_DIR", "/tmp/x/data"],
				["MY_TOOL_STATE_DIR", "/tmp/x/state"],
				["MY_TOOL_LOGS_DIR", "/tmp/x/logs"],
				["MY_TOOL_CACHE_DIR", "/tmp/x/cache"],
				["MY_TOOL_RUNTIME_DIR", "/tmp/x/run"],
				["LOG_OUTPUT", "stderr"],
				["OTEL_SDK_DISABLED", "true"],
			]);
			withEnv(env, () => {
				expect(tracingEnabled()).toBe(false);
				expect(pathsFor("my-tool")).toEqual({
					config: "/tmp/x/config",
					data: "/tmp/x/data",
					state: "/tmp/x/state",
					logs: "/tmp/x/logs",
					cache: "/tmp/x/cache",
					runtime: "/tmp/x/run",
				});
			});
		});

		test("the prefix is given without the underscore", () => {
			withEnv({ HOME: "/home/x", MT_DATA_DIR: "/srv/mt", MY_TOOL_DATA_DIR: "/srv/my-tool" }, () => {
				expect(pathsFor("my-tool", { prefix: "MT" }).data).toBe("/srv/mt");
				expect(pathsFor("my-tool", { prefix: "" }).data).toBe("/srv/my-tool");
				const id = createIdentity("my-tool", { prefix: "MT" });
				expect(pathsFor(id.name, { prefix: id.prefix }).data).toBe("/srv/mt");
			});
			expect(() => pathsFor("my-tool", { prefix: "MT_" })).toThrow(/without the trailing underscore/);
			expect(() => testEnv("MT_", "/tmp/x")).toThrow(/without the trailing underscore/);
		});
	});
}
