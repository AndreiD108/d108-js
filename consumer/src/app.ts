// What a consumer of the kit builds: its identity, settings, CLI tree and HTTP API, each through
// the package name as an installed app imports it.
import { get } from "node:http";
import { join } from "node:path";
import { writeFileAtomic } from "@andreid108/d108/atomicfile";
import { abortSignal, group, leaf, output, root } from "@andreid108/d108/cli";
import { runCli } from "@andreid108/d108/clitest";
import { duration, loadConfig } from "@andreid108/d108/config";
import { checkLines } from "@andreid108/d108/contracttest";
import { addSection } from "@andreid108/d108/doctor";
import { Failure } from "@andreid108/d108/failure";
import { type HttpServer, serve } from "@andreid108/d108/httpserver";
import { createIdentity } from "@andreid108/d108/identity";
import type { App } from "@andreid108/d108/lifecycle";
import { runInProcess } from "@andreid108/d108/lifecycletest";
import { currentLogger } from "@andreid108/d108/logging";
import { metricsEnabled } from "@andreid108/d108/metrics";
import { pathsFor } from "@andreid108/d108/paths";
import { openSecrets } from "@andreid108/d108/secrets";
import { checkSocket, socketAgent, socketFetch, socketPath } from "@andreid108/d108/socket";
import { tracingEnabled } from "@andreid108/d108/tracing";
import { createUpdater, updateCommands, updateSettings } from "@andreid108/d108/updater";
import { add } from "@andreid108/d108/work";
import { Hono } from "hono";
import { z } from "zod";

export const id = createIdentity("kitdemo");
export const PEPPER = "pp-kitdemo01";
export const START = "kitdemo serve";

const schema = z.object({
	greeting: z.string().default("hello"),
	server: z.object({ name: z.string().default("kitdemo") }),
	timeout: duration().default(1000),
	update: updateSettings(),
});

export function settings() {
	return loadConfig(id, schema);
}

export function runtime(): string {
	return process.versions.bun === undefined ? "node" : "bun";
}

export function sock(): string {
	return socketPath(pathsFor(id.name).runtime, id.name);
}

export function api(greeting: string): Hono {
	const hono = new Hono();
	hono.get("/v1/hello", (c) => c.json({ hello: greeting, runtime: runtime() }));
	return hono;
}

export function serveApi(app: Pick<App, "onStop" | "log">, at: { socket: string } | { address: string }): Promise<HttpServer> {
	return serve(api(settings().greeting), { app, ...at });
}

// Loads the settings and opens the store once at start, so the kit's doctor reports both. A bad
// config.json shows there; the commands that need settings load them again and fail on it.
export function preload(): void {
	try {
		settings();
	} catch {
		// doctor's settings section holds the failure.
	}
	openSecrets(id, PEPPER);
	addSection("kitdemo", () => [{ key: "runtime", value: runtime() }]);
}

function updateSettingsOrNone() {
	try {
		return settings().update;
	} catch {
		return undefined;
	}
}

// The run's handle reaches the serve command here; undefined outside run (in runCli).
export function buildTree(app?: App) {
	const top = root(id, { summary: "a consumer of the kit" });
	updateCommands(top, createUpdater(id, { repo: "owner/demo", defaultMode: "manual", settings: updateSettingsOrNone() }));

	leaf(top, "check", "load settings, round-trip a secret, write a data file").action(async () => {
		const cfg = settings();
		const store = openSecrets(id, PEPPER);
		await store.save("token", "s3cret-value");
		const secret = (await store.load("token")) === "s3cret-value";
		await store.delete("token");
		const file = join(pathsFor(id.name).data, "last-check");
		await writeFileAtomic(file, `${id.version}\n`, 0o600);
		add({ greeting_source: cfg.greeting === "hello" ? "default" : "set" });
		currentLogger()?.info("check done", { secret_ok: secret });
		output().json({
			name: id.name,
			version: id.version,
			runtime: runtime(),
			greeting: cfg.greeting,
			server_name: cfg.server.name,
			timeout_ms: cfg.timeout,
			secret,
			file,
			tracing: tracingEnabled(),
			metrics: metricsEnabled(),
		});
	});

	leaf(top, "fail", "end with a not_found failure").action(() => {
		throw new Failure("not_found", "no such thing", "list the things first", { details: { thing: "x" } });
	});

	leaf(top, "serve", "serve the API on the app's socket until stopped", { formats: ["text"] }).action(async () => {
		if (app === undefined) throw new Failure("internal", "serve runs only under run", "start it from main");
		const server = await serveApi(app, { socket: sock() });
		output().text(`READY ${server.socket}\n`);
		await server.closed;
	});

	// The kit's test helpers, run where the app runs: a compiled binary or a Node bundle.
	leaf(top, "selftest", "run the kit's test helpers in this process").action(async () => {
		const cli = await runCli(buildTree(), ["fail"]);
		const harness = await runInProcess(async (inner) => {
			inner.log.info("harness ran");
			inner.stop();
		});
		checkLines([...cli.raw, ...harness.lines]);
		output().json({ cli_exit: cli.exitCode, cli_class: JSON.parse(cli.stderr).class, harness_exit: harness.exitCode, harness_reason: harness.reason, lines: cli.raw.length + harness.lines.length });
	});

	const client = group(top, "client", "talk to the daemon");
	leaf(client, "hello", "ask the daemon for its greeting").action(async () => {
		output().json(await hello(sock(), abortSignal()));
	});
	return top;
}

async function hello(path: string, signal: AbortSignal): Promise<unknown> {
	checkSocket(path, START);
	if (process.versions.bun !== undefined) {
		const res = await socketFetch(path, START)("http://localhost/v1/hello", { signal });
		return res.json();
	}
	const agent = socketAgent(path, START);
	try {
		return await new Promise((resolve, reject) => {
			const req = get({ agent, path: "/v1/hello", signal }, (res) => {
				let body = "";
				res.setEncoding("utf8");
				res.on("data", (chunk: string) => {
					body += chunk;
				});
				res.on("end", () => resolve(JSON.parse(body)));
				res.on("error", reject);
			});
			req.on("error", reject);
		});
	} finally {
		agent.destroy();
	}
}
