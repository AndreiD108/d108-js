import { closeSync, fstatSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Failure } from "../failure/failure.ts";
import type { Identity } from "../identity/identity.ts";
import { testEnv } from "../paths/paths.ts";
import { withEnv, withTempDir } from "../../test/helpers.ts";
import { GOLDEN, NO_LOG_ENV } from "../../test/logs.ts";
import type { Suite } from "../../test/suite.ts";
import { resolveSettings, type Settings, SYSTEM, type System } from "./output.ts";

type Env = Record<string, string | undefined>;

/** A machine with no container and a stdout that no JOURNAL_STREAM names. */
const PLAIN: System = { ...SYSTEM, containerMarkers: [] };

function resolve(env: Env, system: System = PLAIN, id: Identity = GOLDEN): Settings {
	return withEnv({ ...NO_LOG_ENV, ...env }, () => resolveSettings(id, system));
}

const chosen = (settings: Settings) => [settings.output, settings.outputSource];

/** Opens each path for writing and gives body the descriptors; closes them afterwards. */
function withOpen<T>(paths: string[], body: (...fds: number[]) => T): T {
	const fds = paths.map((path) => openSync(path, "a"));
	try {
		return body(...fds);
	} finally {
		for (const fd of fds) closeSync(fd);
	}
}

export function cases({ describe, test, expect }: Suite): void {
	describe("output selection", () => {
		test("the default is the file, in the app's log folder", () => {
			const settings = resolve({});
			expect(chosen(settings)).toEqual(["file", "default"]);
			expect(settings.dir).toMatch(/\/golden\/logs$|\/Logs\/golden$/);
			expect([settings.level, settings.levelSource, settings.error]).toEqual(["info", "default", undefined]);
		});

		test("LOG_OUTPUT chooses; the app's variable wins over it; an empty variable counts as unset", () => {
			expect(chosen(resolve({ LOG_OUTPUT: "stderr" }))).toEqual(["stderr", "LOG_OUTPUT"]);
			expect(chosen(resolve({ LOG_OUTPUT: "stderr", GOLDEN_LOG_OUTPUT: "stdout" }))).toEqual(["stdout", "GOLDEN_LOG_OUTPUT"]);
			expect(chosen(resolve({ LOG_OUTPUT: "stderr", GOLDEN_LOG_OUTPUT: "" }))).toEqual(["stderr", "LOG_OUTPUT"]);
			expect(chosen(resolve({ LOG_OUTPUT: "", GOLDEN_LOG_OUTPUT: "" }))).toEqual(["file", "default"]);
		});

		test("an identity's prefix names the app's variables", () => {
			const id: Identity = { ...GOLDEN, name: "my-tool", prefix: "MT" };
			const env = { MY_TOOL_LOG_OUTPUT: "stdout", MY_TOOL_LOG_LEVEL: "debug", MT_LOG_OUTPUT: undefined, MT_LOG_LEVEL: undefined };
			expect(chosen(resolve(env, PLAIN, id))).toEqual(["file", "default"]);
			const settings = resolve({ ...env, MT_LOG_OUTPUT: "stderr", MT_LOG_LEVEL: "warn" }, PLAIN, id);
			expect([...chosen(settings), settings.level, settings.levelSource]).toEqual(["stderr", "MT_LOG_OUTPUT", "warn", "MT_LOG_LEVEL"]);
			expect(chosen(resolve(env, PLAIN, { ...id, prefix: "" }))).toEqual(["stdout", "MY_TOOL_LOG_OUTPUT"]);
		});

		test("JOURNAL_STREAM chooses stdout only when it names the file behind stdout; a variable wins over it", async () => {
			await withTempDir(async (dir) => {
				withOpen([join(dir, "stdout")], (stdoutFd) => {
					const system = { ...PLAIN, stdoutFd };
					const { dev, ino } = fstatSync(stdoutFd, { bigint: true });
					const journal = `${dev}:${ino}`;
					expect(chosen(resolve({ JOURNAL_STREAM: journal }, system))).toEqual(["stdout", "JOURNAL_STREAM matches stdout"]);
					expect(chosen(resolve({ JOURNAL_STREAM: journal, LOG_OUTPUT: "file" }, system))).toEqual(["file", "LOG_OUTPUT"]);
					for (const other of [`${dev}:${ino + 1n}`, `${dev + 1n}:${ino}`, `${journal}:0`, `x${journal}`, "journal", ""]) {
						expect([other, ...chosen(resolve({ JOURNAL_STREAM: other }, system))]).toEqual([other, "file", "default"]);
					}
					expect(chosen(resolve({ JOURNAL_STREAM: journal }, { ...system, stdoutFd: 1_000_000 }))).toEqual(["file", "default"]);
				});
			});
		});

		test("in a container stdout is chosen only when it is the stdout of the first process", async () => {
			await withTempDir(async (dir) => {
				const marker = join(dir, ".containerenv");
				const pid1 = join(dir, "pid1-stdout");
				const own = join(dir, "own-stdout");
				writeFileSync(marker, "");
				withOpen([own, pid1], (ownFd, pid1Fd) => {
					const system = { ...PLAIN, containerMarkers: [join(dir, ".dockerenv"), marker], containerLog: pid1 };
					expect(chosen(resolve({}, { ...system, stdoutFd: ownFd as number }))).toEqual(["file", "default"]);
					expect(chosen(resolve({}, { ...system, stdoutFd: pid1Fd as number }))).toEqual(["stdout", "stdout is the container's log"]);
					expect(chosen(resolve({ LOG_OUTPUT: "file" }, { ...system, stdoutFd: pid1Fd as number }))).toEqual(["file", "LOG_OUTPUT"]);
					expect(chosen(resolve({}, { ...system, stdoutFd: pid1Fd as number, containerMarkers: [join(dir, ".dockerenv")] }))).toEqual(["file", "default"]);
					expect(chosen(resolve({}, { ...system, stdoutFd: pid1Fd as number, containerLog: join(dir, "unreadable") }))).toEqual(["file", "default"]);
				});
			});
		});

		test("the level comes from the app's variable, then LOG_LEVEL, in any letter case", () => {
			const level = (env: Env) => {
				const settings = resolve(env);
				return [settings.level, settings.levelSource];
			};
			expect(level({ LOG_LEVEL: "warn" })).toEqual(["warn", "LOG_LEVEL"]);
			expect(level({ LOG_LEVEL: "warn", GOLDEN_LOG_LEVEL: "DEBUG" })).toEqual(["debug", "GOLDEN_LOG_LEVEL"]);
			expect(level({ LOG_LEVEL: "Error", GOLDEN_LOG_LEVEL: "" })).toEqual(["error", "LOG_LEVEL"]);
		});

		test("a value outside the set leaves the default and is reported as a usage failure that names the variable", () => {
			const bad = resolve({ LOG_LEVEL: "fatal", GOLDEN_LOG_OUTPUT: "syslog" });
			expect([...chosen(bad), bad.level, bad.levelSource]).toEqual(["file", "default", "info", "default"]);
			expect(bad.error).toBeInstanceOf(Failure);
			expect([bad.error?.class, bad.error?.details]).toEqual(["usage", { variable: "GOLDEN_LOG_OUTPUT", value: "syslog" }]);
			const level = resolve({ LOG_LEVEL: "verbose" });
			expect([level.error?.class, level.error?.message, level.error?.details]).toEqual([
				"usage",
				"LOG_LEVEL=verbose is not one of debug, info, warn, error",
				{ variable: "LOG_LEVEL", value: "verbose" },
			]);
			// The app's variable is the one read: its bad value is not rescued by a good LOG_OUTPUT.
			expect(chosen(resolve({ LOG_OUTPUT: "stderr", GOLDEN_LOG_OUTPUT: "syslog" }))).toEqual(["file", "default"]);
		});

		test("a bad output variable still lets the journal and the container choose", async () => {
			await withTempDir(async (dir) => {
				withOpen([join(dir, "stdout")], (stdoutFd) => {
					const { dev, ino } = fstatSync(stdoutFd, { bigint: true });
					const settings = resolve({ LOG_OUTPUT: "syslog", JOURNAL_STREAM: `${dev}:${ino}` }, { ...PLAIN, stdoutFd });
					expect([...chosen(settings), settings.error?.class]).toEqual(["stdout", "JOURNAL_STREAM matches stdout", "usage"]);
				});
			});
		});

		test("the variables of testEnv send a test's logs to stderr and its folders under one directory", () => {
			const id: Identity = { ...GOLDEN, name: "my-tool" };
			const unset = { MY_TOOL_LOG_OUTPUT: undefined, MY_TOOL_LOG_LEVEL: undefined };
			const settings = resolve({ ...unset, ...testEnv("MY_TOOL", "/tmp/x") }, PLAIN, id);
			expect([...chosen(settings), settings.dir]).toEqual(["stderr", "LOG_OUTPUT", "/tmp/x/logs"]);
		});

		test("testEnv does not clear the app's own output variable: an inherited one wins", () => {
			const id: Identity = { ...GOLDEN, name: "my-tool" };
			const settings = resolve({ MY_TOOL_LOG_LEVEL: undefined, MY_TOOL_LOG_OUTPUT: "file", ...testEnv("MY_TOOL", "/tmp/x") }, PLAIN, id);
			expect(chosen(settings)).toEqual(["file", "MY_TOOL_LOG_OUTPUT"]);
		});
	});
}
