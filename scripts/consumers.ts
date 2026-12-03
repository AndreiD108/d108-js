// Installs the kit the way an app does and runs it three ways; make test-consumers runs it.
//   bun scripts/consumers.ts [ref]      ref: a tag or commit of this repo (default HEAD)
// Under ~/.cache/d108-js/consumer-<time>/ it makes two apps from ../d108's JS templates with
// consumer/src as their source and the kit as a git+file dependency at ref: "bun" (run with bun,
// then compiled and started from an empty folder) and "node" (types for Node only, bundled with
// --target=node, run with node from an empty folder). Each passes tsc, then one scenario per way.
// It needs node, logcheck and git on PATH, and ../d108 (D108_DIR overrides). Committed code only.
import { type SpawnSyncReturns, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { checkLines, findLogcheck } from "../src/contracttest/contracttest.ts";
import { exitCode, Failure } from "../src/failure/failure.ts";
import { testEnv } from "../src/paths/paths.ts";

const REPO = resolve(dirname(import.meta.dirname));
const D108 = resolve(REPO, process.env.D108_DIR ?? "../d108");
const NAME = "kitdemo";
const BUILD_VERSION = "0.0.0-consumer";
const SERVE_READY_MS = 15_000;
const CHILD_DEADLINE_MS = 60_000;

type Way = { consumer: string; dir: string; cmd: string[]; runtime: "bun" | "node"; version?: string };
type Row = { consumer: string; step: string; ok: boolean; detail: string };

const rows: Row[] = [];

function record(consumer: string, step: string, ok: boolean, detail = ""): boolean {
	rows.push({ consumer, step, ok, detail });
	console.log(`${ok ? "ok  " : "FAIL"} ${consumer.padEnd(8)} ${step}${detail === "" ? "" : `: ${detail}`}`);
	return ok;
}

function sh(cmd: string[], cwd: string, env?: NodeJS.ProcessEnv): SpawnSyncReturns<string>;
function sh(cmd: string[], cwd: string, env: NodeJS.ProcessEnv, encoding: "buffer"): SpawnSyncReturns<Buffer>;
function sh(cmd: string[], cwd: string, env: NodeJS.ProcessEnv = process.env, encoding: "utf8" | "buffer" = "utf8"): SpawnSyncReturns<string | Buffer> {
	const [bin, ...args] = cmd;
	if (bin === undefined) throw new TypeError("sh: empty command");
	return spawnSync(bin, args, { cwd, env, encoding, timeout: 300_000, maxBuffer: 64 * 1024 * 1024 });
}

function tail(run: SpawnSyncReturns<string>): string {
	const text = `${run.stdout ?? ""}${run.stderr ?? ""}${run.error?.message ?? ""}`.trim();
	return text.split("\n").slice(-15).join("\n");
}

function check(consumer: string, step: string, run: SpawnSyncReturns<string>, detail = ""): boolean {
	return record(consumer, step, run.status === 0, run.status === 0 ? detail : `exit ${run.status}\n${tail(run)}`);
}

function kitPins(): Record<string, string> {
	const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
	const nodeTypes = JSON.parse(readFileSync(join(REPO, "node_modules/@types/node/package.json"), "utf8"));
	return { ...pkg.dependencies, ...pkg.devDependencies, "@types/node": nodeTypes.version };
}

// The template sets an app copies, the placeholder replaced, consumer/src as the source.
function makeApp(dir: string, ref: string, types: "bun" | "node"): void {
	mkdirSync(dir, { recursive: true });
	for (const set of ["base", "app"]) cpSync(join(D108, "skill/assets/js", set), dir, { recursive: true });
	for (const file of ["Makefile", "install.sh", "scripts/release.sh"]) {
		const path = join(dir, file);
		writeFileSync(path, readFileSync(path, "utf8").replaceAll("<app>", NAME));
	}
	cpSync(join(REPO, "consumer/src"), join(dir, "src"), { recursive: true });
	const pins = kitPins();
	const pin = (name: string) => [name, pins[name] ?? ""];
	const dev = types === "bun" ? ["typescript", "@biomejs/biome", "@types/bun"] : ["typescript", "@biomejs/biome", "@types/node"];
	const pkg = {
		name: NAME,
		private: true,
		type: "module",
		dependencies: {
			"@andreid108/d108": `git+file://${REPO}#${ref}`,
			...Object.fromEntries(["hono", "zod"].map(pin)),
		},
		devDependencies: Object.fromEntries(dev.map(pin)),
	};
	writeFileSync(join(dir, "package.json"), `${JSON.stringify(pkg, null, "\t")}\n`);
	if (types === "node") {
		const path = join(dir, "tsconfig.json");
		writeFileSync(path, readFileSync(path, "utf8").replace('"types": ["bun"]', '"types": ["node"]'));
		rmSync(join(dir, "src/app.test.ts"));
	}
}

function installed(consumer: string, dir: string, sha: string): boolean {
	const started = Date.now();
	if (!check(consumer, "install", sh(["bun", "install"], dir), `${Date.now() - started} ms`)) return false;
	const kit = join(dir, "node_modules/@andreid108/d108");
	const tree = sh(["git", "ls-tree", "-r", "--name-only", sha], REPO).stdout.trim().split("\n").sort();
	const copied = listFiles(kit).filter((f) => f !== ".bun-tag").sort();
	const same = tree.length === copied.length && tree.every((f, i) => f === copied[i]);
	const tag = readFileSync(join(kit, ".bun-tag"), "utf8").trim();
	const changed = same ? tree.filter((f) => !readFileSync(join(kit, f)).equals(sh(["git", "cat-file", "blob", `${sha}:${f}`], REPO, process.env, "buffer").stdout)) : [];
	const ok = same && tag === sha && changed.length === 0;
	const why = tag !== sha ? `installed ${tag}, want ${sha}` : !same ? `git has ${tree.length} files, node_modules ${copied.length}` : `differs from git: ${changed.slice(0, 5).join(", ")}`;
	return record(consumer, "the ref's tree, as it is", ok, ok ? `${tree.length} files at ${sha.slice(0, 7)}` : why);
}

function listFiles(dir: string, prefix = ""): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
		e.isDirectory() ? listFiles(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`],
	);
}

// The httpserver file a build took, from its metafile.
function entryIn(metafile: string): string {
	const inputs = Object.keys(JSON.parse(readFileSync(metafile, "utf8")).inputs);
	const hit = inputs.filter((p) => /@andreid108\/d108\/src\/httpserver\/(bun|node)\.ts$/.test(p));
	return hit.map((p) => p.replace(/.*\//, "")).join(",");
}

type Child = { status: number | null; stdout: string; stderr: string };

function runWay(way: Way, args: string[], env: NodeJS.ProcessEnv): Child {
	const [bin, ...rest] = way.cmd;
	if (bin === undefined) throw new TypeError("empty command");
	const run = spawnSync(bin, [...rest, ...args], { cwd: way.dir, env, encoding: "utf8", timeout: CHILD_DEADLINE_MS, killSignal: "SIGKILL" });
	return { status: run.status, stdout: run.stdout ?? "", stderr: run.stderr ?? "" };
}

function scenarioEnv(root: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!/^(OTEL_|LOG_|KITDEMO_)/.test(key)) env[key] = value;
	}
	return { ...env, ...testEnv("KITDEMO", root), LOG_OUTPUT: "file", KITDEMO_SERVER_NAME: "from-env", KITDEMO_TIMEOUT: "2s" };
}

function json(text: string): Record<string, unknown> | undefined {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function matches(got: Record<string, unknown> | undefined, want: Record<string, unknown>): boolean {
	return got !== undefined && Object.entries(want).every(([k, v]) => JSON.stringify(got[k]) === JSON.stringify(v));
}

async function scenario(way: Way): Promise<void> {
	const c = way.consumer;
	const root = join(way.dir, "..", `state-${c}`);
	rmSync(root, { recursive: true, force: true });
	const env = scenarioEnv(root);
	mkdirSync(join(root, "config"), { recursive: true, mode: 0o700 });
	writeFileSync(join(root, "config/config.json"), '{"greeting": "from-file"}\n', { mode: 0o600 });

	const checked = runWay(way, ["check"], env);
	const want = { greeting: "from-file", server_name: "from-env", timeout_ms: 2000, secret: true, tracing: false, metrics: false, runtime: way.runtime };
	const got = json(checked.stdout);
	const checkOk = checked.status === 0 && matches(got, { ...want, ...(way.version ? { version: way.version } : {}) });
	record(c, "check", checkOk, checkOk ? `version ${got?.version}` : `exit ${checked.status}\n${checked.stdout}${checked.stderr}`);

	const failed = runWay(way, ["fail"], env);
	const notFound = exitCode(new Failure("not_found", "x", "y"));
	const envelope = json(failed.stderr);
	const failOk = failed.status === notFound && envelope?.class === "not_found";
	record(c, "fail", failOk, failOk ? `exit ${notFound}` : `exit ${failed.status} (want ${notFound})\n${failed.stderr}`);

	const self = runWay(way, ["selftest"], env);
	const selfOk = self.status === 0 && matches(json(self.stdout), { cli_exit: notFound, cli_class: "not_found", harness_exit: 0, harness_reason: "app" });
	record(c, "selftest: clitest, lifecycletest, contracttest", selfOk, selfOk ? "" : `exit ${self.status}\n${self.stdout}${self.stderr}`);

	const doctor = runWay(way, ["doctor", "--format", "json"], env);
	const report = json(doctor.stdout) as Record<string, Record<string, { value: string }>> | undefined;
	record(
		c,
		"doctor",
		doctor.status === 0 && report?.settings?.greeting?.value === "from-file" && report?.secrets !== undefined && report?.kitdemo?.runtime?.value === way.runtime &&
			report?.update?.["update.mode"]?.value === "manual",
		doctor.status === 0 ? `sections ${Object.keys(report ?? {}).join(", ")}` : `exit ${doctor.status}\n${doctor.stderr}`,
	);

	// Not run from an installed release: the updater refuses and names install.sh.
	const update = runWay(way, ["update", "--check"], env);
	const conflict = exitCode(new Failure("conflict", "x", "y"));
	const updateOk = update.status === conflict && String(json(update.stderr)?.next_step ?? "").includes("install.sh");
	record(c, "update outside an install", updateOk, updateOk ? `exit ${conflict}` : `exit ${update.status} (want ${conflict})\n${update.stderr}`);

	const early = runWay(way, ["client", "hello"], env);
	const remote = json(early.stderr);
	const noDaemon = exitCode(new Failure("remote", "x", "y"));
	const earlyOk = early.status === noDaemon && String(remote?.next_step ?? "").includes("kitdemo serve");
	record(c, "client with no daemon", earlyOk, earlyOk ? `exit ${noDaemon}` : `exit ${early.status} (want ${noDaemon})\n${early.stderr}`);

	const servePid = await serveAndCall(way, env);

	const logs = join(root, "logs");
	const lines = existsSync(logs) ? readdirSync(logs).flatMap((f) => readFileSync(join(logs, f), "utf8").split(/(?<=\n)/).filter((l) => l !== "")) : [];
	const events = new Set(lines.map((l) => json(l)?.event_name).filter((e) => typeof e === "string"));
	if (servePid !== undefined) {
		const stop = lines.map((l) => json(l)).find((l) => l?.event_name === "process.stop" && l["process.pid"] === servePid);
		const stopOk = matches(stop, { exit_code: 143, stop_errors: 0, reason: "signal", signal: "SIGTERM" });
		record(c, "serve's process.stop", stopOk, stopOk ? "" : JSON.stringify(stop ?? "no line"));
	}
	const need = ["process.start", "command.run", "request.handled", "process.stop"];
	const missing = need.filter((e) => !events.has(e));
	try {
		checkLines(lines);
		record(c, "logcheck", missing.length === 0, missing.length === 0 ? `${lines.length} lines` : `no ${missing.join(", ")} line`);
	} catch (error) {
		record(c, "logcheck", false, String(error));
	}
}

// The serving child's pid, once it reached its SIGTERM.
async function serveAndCall(way: Way, env: NodeJS.ProcessEnv): Promise<number | undefined> {
	const c = way.consumer;
	const [bin, ...rest] = way.cmd;
	if (bin === undefined) throw new TypeError("empty command");
	const child = spawn(bin, [...rest, "serve", "--format", "text"], { cwd: way.dir, env, stdio: ["ignore", "pipe", "pipe"] });
	const deadline = setTimeout(() => child.kill("SIGKILL"), CHILD_DEADLINE_MS);
	let out = "";
	let err = "";
	child.stdout.on("data", (b: Buffer) => {
		out += b.toString();
	});
	child.stderr.on("data", (b: Buffer) => {
		err += b.toString();
	});
	const exited = new Promise<number | null>((done) => child.on("exit", (code, signal) => done(code ?? (signal === null ? null : 128))));
	const ready = await Promise.race([
		new Promise<boolean>((done) => {
			const poll = setInterval(() => {
				if (out.includes("READY ")) {
					clearInterval(poll);
					done(true);
				}
			}, 20);
			setTimeout(() => {
				clearInterval(poll);
				done(false);
			}, SERVE_READY_MS);
		}),
		exited.then(() => false),
	]);
	if (!record(c, "serve on the socket", ready, ready ? "" : `no READY line\n${err}`)) {
		child.kill("SIGKILL");
		clearTimeout(deadline);
		await exited;
		return undefined;
	}
	const socket = out.replace(/[\s\S]*READY /, "").trim();
	const called = runWay(way, ["client", "hello"], env);
	record(c, "client through the socket", called.status === 0 && matches(json(called.stdout), { hello: "from-file", runtime: way.runtime }), `exit ${called.status}${called.status === 0 && matches(json(called.stdout), { hello: "from-file", runtime: way.runtime }) ? "" : `\n${called.stdout}${called.stderr}`}`);
	child.kill("SIGTERM");
	const code = await exited;
	clearTimeout(deadline);
	record(c, "SIGTERM", code === 143 && !existsSync(socket), `exit ${code}${existsSync(socket) ? ", socket file left" : ""}${code === 143 ? "" : `\n${err}`}`);
	return child.pid;
}

async function main(): Promise<number> {
	const ref = process.argv[2] ?? "HEAD";
	const missing = ["node", "git"].filter((bin) => sh(["sh", "-c", `command -v ${bin}`], REPO).status !== 0);
	if (findLogcheck() === undefined) missing.push("logcheck");
	if (!existsSync(join(D108, "skill/assets/js/app"))) missing.push(`${D108}/skill/assets/js (set D108_DIR)`);
	if (missing.length > 0) {
		console.error(`consumers: missing ${missing.join(", ")}`);
		return 2;
	}
	const sha = sh(["git", "rev-parse", "--verify", `${ref}^{commit}`], REPO).stdout.trim();
	if (sha === "") {
		console.error(`consumers: ${ref} is not a commit of ${REPO}`);
		return 2;
	}
	const dirty = sh(["git", "status", "--porcelain"], REPO).stdout.trim() !== "";
	const run = join(homedir(), ".cache/d108-js", `consumer-${new Date().toISOString().replace(/[:.]/g, "-")}`);
	console.log(`consumers: kit at ${ref} (${sha.slice(0, 7)})${dirty ? "; uncommitted changes are not in it" : ""}; under ${run}`);

	const bunDir = join(run, "bun");
	makeApp(bunDir, ref, "bun");
	if (installed("bun", bunDir, sha)) {
		check("bun", "tsc", sh(["bun", "run", "--bun", "tsc", "--noEmit"], bunDir));
		check("bun", "bun test", sh(["bun", "test"], bunDir));
		const resolved = Bun.resolveSync("@andreid108/d108/httpserver", bunDir);
		record("bun", "httpserver entry under bun", resolved.endsWith("/httpserver/bun.ts"), resolved.replace(/.*\/src\//, "src/"));
		await scenario({ consumer: "bun", dir: bunDir, cmd: ["bun", "src/main.ts"], runtime: "bun" });

		const built = sh(["make", "build", `VERSION=${BUILD_VERSION}`], bunDir);
		if (check("compiled", "make build", built)) {
			const meta = join(run, "compiled.meta.json");
			sh(["bun", "build", "src/main.ts", "--compile", `--metafile=${meta}`, "--outfile", join(run, "compiled-meta-only")], bunDir);
			const entry = existsSync(meta) ? entryIn(meta) : "no metafile";
			record("compiled", "httpserver entry in the binary", entry === "bun.ts", entry);
			const empty = join(run, "compiled-empty");
			mkdirSync(empty);
			cpSync(join(bunDir, "bin", NAME), join(empty, NAME));
			record("compiled", "binary size", true, `${(statSync(join(empty, NAME)).size / 1e6).toFixed(1)} MB`);
			await scenario({ consumer: "compiled", dir: empty, cmd: [join(empty, NAME)], runtime: "bun", version: BUILD_VERSION });
		}
	}

	const nodeDir = join(run, "node");
	makeApp(nodeDir, ref, "node");
	if (installed("node", nodeDir, sha)) {
		check("node", "tsc (types: node)", sh(["bun", "run", "--bun", "tsc", "--noEmit"], nodeDir));
		const direct = sh(["node", "src/main.ts"], nodeDir);
		record("node", "node runs the source: refused", direct.status !== 0 && direct.stderr.includes("ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING"), direct.status === 0 ? "node ran it: Node now strips types under node_modules" : "ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING");
		const meta = join(nodeDir, "dist/meta.json");
		if (check("node", "bun build --target=node", sh(["bun", "build", "src/main.ts", "--target=node", "--outfile", "dist/main.js", `--metafile=${meta}`], nodeDir))) {
			const entry = entryIn(meta);
			record("node", "httpserver entry in the bundle", entry === "node.ts", entry);
			const empty = join(run, "node-empty");
			mkdirSync(empty);
			cpSync(join(nodeDir, "dist/main.js"), join(empty, "main.js"));
			record("node", "bundle size", true, `${(statSync(join(empty, "main.js")).size / 1e6).toFixed(1)} MB`);
			await scenario({ consumer: "node", dir: empty, cmd: ["node", join(empty, "main.js")], runtime: "node" });
		}
	}

	const failed = rows.filter((r) => !r.ok);
	console.log(failed.length === 0 ? `consumers: all ${rows.length} checks passed` : `consumers: ${failed.length} of ${rows.length} checks failed`);
	return failed.length === 0 ? 0 : 1;
}

process.exit(await main());
