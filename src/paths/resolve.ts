import { join } from "node:path";

/** The six directories of one app (contract.md section 9.3). */
export type Paths = {
	/** Settings and secrets; it moves with the user to a new machine. */
	readonly config: string;
	/** What the app cannot regenerate; it moves with the user. */
	readonly data: string;
	/** What the app rebuilds over time; it stays on the machine. */
	readonly state: string;
	/** The log files of contract.md section 5. */
	readonly logs: string;
	/** What the app can refetch. */
	readonly cache: string;
	/** Sockets, pid and lock files; cleared at logout or reboot. */
	readonly runtime: string;
};

export type Resolver = {
	app: string;
	/** With its trailing underscore: "MYAPP_". */
	prefix: string;
	/** process.platform: "darwin" is macOS, anything else resolves as Linux. */
	platform: string;
	home: string;
	env: Record<string, string | undefined>;
	uid: number;
};

export function resolvePaths(r: Resolver): Paths {
	// The app variable, then the base variable with the app name appended, then the default.
	const pick = (appVar: string, baseVar: string, fallback: string): string => {
		const own = r.env[r.prefix + appVar];
		if (own !== undefined && own !== "") return own;
		const base = baseVar === "" ? undefined : r.env[baseVar];
		if (base !== undefined && base !== "") return join(base, r.app);
		return fallback;
	};
	const tmpRuntime = join("/tmp", `${r.app}-${r.uid}`);

	if (r.platform === "darwin") {
		const support = join(r.home, "Library", "Application Support", r.app);
		return {
			config: pick("CONFIG_DIR", "XDG_CONFIG_HOME", join(support, "config")),
			data: pick("DATA_DIR", "XDG_DATA_HOME", join(support, "data")),
			state: pick("STATE_DIR", "XDG_STATE_HOME", join(support, "state")),
			logs: pick("LOGS_DIR", "", join(r.home, "Library", "Logs", r.app)),
			cache: pick("CACHE_DIR", "XDG_CACHE_HOME", join(r.home, "Library", "Caches", r.app)),
			runtime: pick("RUNTIME_DIR", "TMPDIR", tmpRuntime),
		};
	}
	const state = pick("STATE_DIR", "XDG_STATE_HOME", join(r.home, ".local", "state", r.app));
	return {
		config: pick("CONFIG_DIR", "XDG_CONFIG_HOME", join(r.home, ".config", r.app)),
		data: pick("DATA_DIR", "XDG_DATA_HOME", join(r.home, ".local", "share", r.app)),
		state,
		logs: pick("LOGS_DIR", "", join(state, "logs")),
		cache: pick("CACHE_DIR", "XDG_CACHE_HOME", join(r.home, ".cache", r.app)),
		runtime: pick("RUNTIME_DIR", "XDG_RUNTIME_DIR", tmpRuntime),
	};
}
