// Resolves the six per-app directories of contract.md section 9.3 on Linux and macOS. For each:
// the app's own variable (<APP>_CONFIG_DIR and so on), then the XDG variable, then the platform
// default. Nothing here creates a directory.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { envPrefixFor } from "../identity/identity.ts";
import { type Paths, resolvePaths } from "./resolve.ts";

export type { Paths } from "./resolve.ts";

export type PathsOptions = {
	/**
	 * The environment prefix without its trailing underscore ("MYAPP"), the form an Identity's
	 * prefix has, when it differs from the one derived from the app name:
	 * pathsFor(id.name, { prefix: id.prefix }). Empty keeps the derived prefix.
	 */
	prefix?: string;
};

/**
 * Returns the directories of app, read from the process environment. It throws on a prefix with
 * a trailing underscore, so "MYAPP_" cannot read MYAPP__CONFIG_DIR silently.
 */
export function pathsFor(app: string, options: PathsOptions = {}): Paths {
	const prefix = options.prefix ?? "";
	refuseUnderscore("pathsFor", prefix);
	const home = process.env.HOME;
	return resolvePaths({
		app,
		prefix: prefix === "" ? envPrefixFor(app) : `${prefix}_`,
		platform: process.platform,
		home: home === undefined || home === "" ? tmpdir() : home,
		env: process.env,
		uid: process.getuid?.() ?? 0,
	});
}

/**
 * Returns the variables that put every directory of an app under dir, for a child process's
 * `env` or for process.env in a test: <PREFIX>_CONFIG_DIR=<dir>/config, _DATA_DIR=<dir>/data,
 * _STATE_DIR=<dir>/state, _LOGS_DIR=<dir>/logs, _CACHE_DIR=<dir>/cache, _RUNTIME_DIR=<dir>/run,
 * plus LOG_OUTPUT=stderr so the run writes no log file and OTEL_SDK_DISABLED=true so it sends no
 * spans or metrics to the real agent. prefix is without the trailing underscore ("MYAPP"). It
 * does not clear what the parent environment carries: an inherited <PREFIX>_LOG_OUTPUT wins
 * over LOG_OUTPUT, and TRACEPARENT would join the run to the parent's trace; a harness that
 * builds a child environment strips those first. A test of telemetry sets OTEL_SDK_DISABLED
 * to "false" over these.
 */
export function testEnv(prefix: string, dir: string): Record<string, string> {
	refuseUnderscore("testEnv", prefix);
	return {
		[`${prefix}_CONFIG_DIR`]: join(dir, "config"),
		[`${prefix}_DATA_DIR`]: join(dir, "data"),
		[`${prefix}_STATE_DIR`]: join(dir, "state"),
		[`${prefix}_LOGS_DIR`]: join(dir, "logs"),
		[`${prefix}_CACHE_DIR`]: join(dir, "cache"),
		[`${prefix}_RUNTIME_DIR`]: join(dir, "run"),
		LOG_OUTPUT: "stderr",
		OTEL_SDK_DISABLED: "true",
	};
}

function refuseUnderscore(call: string, prefix: string): void {
	if (prefix.endsWith("_")) {
		throw new TypeError(`${call}: prefix ${JSON.stringify(prefix)}: give the prefix without the trailing underscore`);
	}
}
