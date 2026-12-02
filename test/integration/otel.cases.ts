// Tracing, metrics and units of work against a real OTLP HTTP receiver (the collector binary),
// in a child process on this lane's runtime and as a compiled Bun binary, and shutdown against
// endpoints that refuse or never answer.
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkLines, findLogcheck } from "../../src/contracttest/contracttest.ts";
import { withTempDir } from "../helpers.ts";
import { NO_LOG_ENV, type Parsed, parse } from "../logs.ts";
import { closedEndpoint, PARENT, PARENT_SPAN, PARENT_TRACE } from "../otel.ts";
import type { Suite } from "../suite.ts";

const CHILD = fileURLToPath(new URL("./otel-child.ts", import.meta.url));
const REPO = fileURLToPath(new URL("../..", import.meta.url));
const SERVER_KIND = 2;
const INTERNAL_KIND = 1;
/** A child still running after this is killed, so a hung shutdown fails its case instead of outliving the lane. */
const CHILD_DEADLINE_MS = 25_000;

function onPath(name: string): string | undefined {
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (dir === "") continue;
		try {
			const path = join(dir, name);
			if (!statSync(path).isFile()) continue;
			accessSync(path, constants.X_OK);
			return path;
		} catch {
			// Not in this folder.
		}
	}
	return undefined;
}

type Exit = { code: number | null; lines: string[]; stderr: string; ms: number };

/** Runs cmd with this environment minus the log and trace variables, plus vars, its lines on stdout. */
function run(cmd: string[], vars: Record<string, string>): Promise<Exit> {
	const env: Record<string, string | undefined> = { ...process.env };
	for (const name of [...Object.keys(NO_LOG_ENV), "TRACEPARENT", "TRACESTATE", "OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_RESOURCE_ATTRIBUTES"]) delete env[name];
	const started = performance.now();
	return new Promise((resolve, reject) => {
		const child = spawn(cmd[0] as string, cmd.slice(1), { env: { ...env, LOG_OUTPUT: "stdout", ...vars }, stdio: ["ignore", "pipe", "pipe"] });
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
		const deadline = setTimeout(() => child.kill("SIGKILL"), CHILD_DEADLINE_MS);
		child.on("error", reject);
		child.on("close", (code) => {
			clearTimeout(deadline);
			const text = Buffer.concat(out).toString();
			resolve({ code, lines: text === "" ? [] : text.replace(/\n$/, "").split("\n").map((line) => `${line}\n`), stderr: Buffer.concat(err).toString(), ms: performance.now() - started });
		});
	});
}

/** The child on the runtime that runs this lane. */
const here = (...args: string[]) => [process.execPath, CHILD, ...args];

/** The child compiled with bun build --compile into dir. */
function compiledChild(dir: string): string {
	const out = join(dir, "otel-child");
	const build = spawnSync(onPath("bun") as string, ["build", "--compile", CHILD, "--outfile", out], { cwd: REPO, encoding: "utf8" });
	if (build.status !== 0) throw new Error(`bun build --compile failed: ${build.stderr}`);
	return out;
}

/** How a case starts the child: on this lane's runtime, or as a compiled Bun binary. */
type Runner = { name: string; skip: boolean; with: (body: (child: (...args: string[]) => string[]) => Promise<void>) => Promise<void> };

type Received = { spans: Parsed[]; metrics: Parsed[]; resources: Record<string, unknown>[] };

/** OTLP JSON attributes as key to value (intValue stays a string, as OTLP JSON writes it). */
function attrsOf(list: unknown): Record<string, unknown> {
	return Object.fromEntries((list as { key: string; value: Record<string, unknown> }[]).map((a) => [a.key, Object.values(a.value)[0]]));
}

/** What the collector's file holds for one service.instance.id. */
function received(file: string, instanceId: string): Received {
	const got: Received = { spans: [], metrics: [], resources: [] };
	if (!existsSync(file)) return got;
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (line === "") continue;
		const data = JSON.parse(line) as Record<string, Parsed[]>;
		for (const [kind, scopes, into] of [
			["resourceSpans", "scopeSpans", got.spans],
			["resourceMetrics", "scopeMetrics", got.metrics],
		] as const) {
			for (const group of data[kind] ?? []) {
				const resource = attrsOf((group.resource as Parsed).attributes);
				if (resource["service.instance.id"] !== instanceId) continue;
				got.resources.push(resource);
				for (const scope of (group[scopes] ?? []) as Parsed[]) into.push(...((scope.spans ?? scope.metrics ?? []) as Parsed[]));
			}
		}
	}
	return got;
}

/** Polls received until done says it is all there, for up to 15 s. */
async function waitFor(file: string, instanceId: string, done: (r: Received) => boolean): Promise<Received> {
	const until = performance.now() + 15_000;
	for (;;) {
		const got = received(file, instanceId);
		if (done(got) || performance.now() > until) return got;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

function portOpen(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect(port, "127.0.0.1");
		socket.once("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("error", () => resolve(false));
	});
}

type Collector = { endpoint: string; file: string };

/** Runs body with the collector receiving OTLP HTTP on a free port and writing what it gets to a JSON-lines file. */
async function withCollector(body: (collector: Collector) => Promise<void>): Promise<void> {
	await withTempDir(async (dir) => {
		const endpoint = await closedEndpoint();
		const port = Number(new URL(endpoint).port);
		const file = join(dir, "received.jsonl");
		const config = join(dir, "collector.yaml");
		writeFileSync(
			config,
			[
				"receivers:",
				"  otlp:",
				"    protocols:",
				"      http:",
				`        endpoint: 127.0.0.1:${port}`,
				"exporters:",
				"  file:",
				`    path: ${file}`,
				"service:",
				"  telemetry:",
				"    metrics:",
				"      level: none",
				"  pipelines:",
				"    traces: { receivers: [otlp], exporters: [file] }",
				"    metrics: { receivers: [otlp], exporters: [file] }",
				"",
			].join("\n"),
		);
		const collector = spawn(onPath("otelcol-contrib") as string, ["--config", config], { stdio: ["ignore", "ignore", "pipe"] });
		const log: Buffer[] = [];
		collector.stderr.on("data", (chunk: Buffer) => log.push(chunk));
		const exited = new Promise((resolve) => collector.on("close", resolve));
		try {
			const until = performance.now() + 15_000;
			while (!(await portOpen(port))) {
				if (collector.exitCode !== null || performance.now() > until) throw new Error(`the collector did not start: ${Buffer.concat(log).toString().slice(-2000)}`);
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			await body({ endpoint, file });
		} finally {
			collector.kill("SIGTERM");
			await exited;
		}
	});
}

function byName(spans: Parsed[]): Map<string, Parsed> {
	return new Map(spans.map((span) => [span.name as string, span]));
}

/** A metric's one data point. */
function point(metrics: Parsed[], name: string): Parsed | undefined {
	const metric = metrics.find((m) => m.name === name);
	const data = (metric?.sum ?? metric?.histogram) as { dataPoints: Parsed[] } | undefined;
	return data?.dataPoints[0];
}

/** A server that accepts connections and never answers. */
async function silentServer(): Promise<{ server: Server; endpoint: string; close: () => Promise<void> }> {
	const sockets: Socket[] = [];
	const server = createServer((socket) => sockets.push(socket));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return {
		server,
		endpoint: `http://127.0.0.1:${port}`,
		close: () => {
			for (const socket of sockets) socket.destroy();
			return new Promise((resolve) => server.close(() => resolve()));
		},
	};
}

export function cases({ describe, test, expect }: Suite): void {
	const haveCollector = onPath("otelcol-contrib") !== undefined && findLogcheck() !== undefined;
	const runners: Runner[] = [
		{ name: "on this runtime", skip: false, with: (body) => body(here) },
		{
			name: "as a compiled Bun binary",
			skip: onPath("bun") === undefined,
			with: (body) =>
				withTempDir(async (dir) => {
					const binary = compiledChild(dir);
					await body((...args) => [binary, ...args]);
				}),
		},
	];

	/** The tree run's checks: the child's lines, then what the collector got. */
	async function checkTree(cmd: string[], collector: Collector): Promise<void> {
		const exit = await run(cmd, { OTEL_EXPORTER_OTLP_ENDPOINT: collector.endpoint, TRACEPARENT: PARENT });
		expect([exit.code, exit.stderr]).toEqual([0, ""]);
		const lines = exit.lines.map(parse);
		expect(lines).toHaveLength(24 * 4 + 2);
		expect(lines.at(-1)?.["stop.traces"]).toBe("ok");
		expect(lines.at(-1)?.["stop.metrics"]).toBe("ok");
		checkLines(exit.lines);

		const instanceId = lines[0]?.["service.instance.id"] as string;
		const got = await waitFor(collector.file, instanceId, (r) => r.spans.length >= 49 && point(r.metrics, "otelchild.size") !== undefined);
		const spans = byName(got.spans);
		expect(got.spans).toHaveLength(49);
		const root = spans.get("tree") as Parsed;
		expect([root.traceId, root.parentSpanId, root.kind]).toEqual([PARENT_TRACE, PARENT_SPAN, INTERNAL_KIND]);
		for (let i = 0; i < 24; i++) {
			const task = spans.get(`task-${i}`) as Parsed;
			const child = spans.get(`child-${i}`) as Parsed;
			expect([task.traceId, task.parentSpanId, task.kind]).toEqual([PARENT_TRACE, root.spanId, INTERNAL_KIND]);
			expect([child.traceId, child.parentSpanId, child.kind]).toEqual([PARENT_TRACE, task.spanId, SERVER_KIND]);
			const taskLine = lines.find((l) => l.body === "task" && l.i === i);
			const childLine = lines.find((l) => l.body === "child" && l.i === i);
			expect([taskLine?.trace_id, taskLine?.span_id]).toEqual([PARENT_TRACE, task.spanId]);
			expect([childLine?.trace_id, childLine?.span_id]).toEqual([PARENT_TRACE, child.spanId]);
			expect(attrsOf(child.attributes)["rpc.method"]).toBe(`child-${i}`);
		}
		for (const resource of got.resources) {
			expect([resource["service.name"], resource["service.version"], resource["process.pid"]]).toEqual(["otelchild", "2.3.4", String(lines[0]?.["process.pid"])]);
			expect(resource["telemetry.sdk.language"]).toBe("nodejs");
		}
		expect(point(got.metrics, "otelchild.items")?.asDouble).toBe(24);
		expect([point(got.metrics, "otelchild.size")?.count, point(got.metrics, "otelchild.size")?.sum]).toEqual(["1", 42]);
	}

	// The exporter's request and its retries outlive the shutdown bound; OTEL_EXPORTER_OTLP_TIMEOUT
	// ends them, and with them the process.
	const exporterTimeoutMs = 2000;

	/** Runs the stall child against endpoint: its lines pass logcheck and hold a WARN for the failed export; returns its "stopped" line. */
	async function stall(cmd: string[], endpoint: string): Promise<Parsed> {
		const exit = await run(cmd, { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OTEL_EXPORTER_OTLP_TIMEOUT: String(exporterTimeoutMs) });
		expect([exit.code, exit.stderr]).toEqual([0, ""]);
		checkLines(exit.lines);
		const lines = exit.lines.map(parse);
		expect(lines.filter((l) => l.body === "otel sdk error" && l.severity_text === "WARN").length).toBeGreaterThanOrEqual(1);
		const stopped = lines.find((l) => l.body === "stopped") as Parsed;
		expect(stopped["stop.elapsed_ms"] as number).toBeLessThanOrEqual(1500);
		expect(exit.ms).toBeLessThanOrEqual(exporterTimeoutMs + 5000);
		return stopped;
	}

	for (const runner of runners) {
		const withCollectorTest = test.skipIf(!haveCollector || runner.skip);
		const plain = test.skipIf(runner.skip || findLogcheck() === undefined);

		describe(`OTLP over HTTP to the collector, ${runner.name} [missing: otelcol-contrib and logcheck on PATH; bun for the compiled binary]`, () => {
			withCollectorTest(
				"a tree of 24 parallel units across await, ids on the lines, the resource, a counter and a histogram",
				() => runner.with((child) => withCollector((collector) => checkTree(child("tree"), collector))),
				60_000,
			);

			withCollectorTest(
				"forceFlush delivers the metrics with no shutdown",
				() =>
					runner.with((child) =>
						withCollector(async (collector) => {
							const exit = await run(child("flush"), { OTEL_EXPORTER_OTLP_ENDPOINT: collector.endpoint });
							expect([exit.code, exit.stderr]).toEqual([0, ""]);
							const flushed = exit.lines.map(parse).find((l) => l.body === "flushed") as Parsed;
							expect(flushed["flush.metrics"]).toBe("ok");
							const got = await waitFor(collector.file, flushed["service.instance.id"] as string, (r) => point(r.metrics, "otelchild.size") !== undefined);
							expect(point(got.metrics, "otelchild.items")?.asDouble).toBe(3);
							expect([point(got.metrics, "otelchild.size")?.count, point(got.metrics, "otelchild.size")?.sum]).toEqual(["1", 7]);
						}),
					),
				60_000,
			);

			withCollectorTest(
				"a child process continues the trace through TRACEPARENT from childEnv",
				() =>
					runner.with((child) =>
						withCollector(async (collector) => {
							const exit = await run(child("parent"), { OTEL_EXPORTER_OTLP_ENDPOINT: collector.endpoint, OTEL_CHILD_CMD: JSON.stringify(child("inner")) });
							expect([exit.code, exit.stderr]).toEqual([0, ""]);
							checkLines(exit.lines);
							const lines = exit.lines.map(parse);
							const outer = lines.find((l) => l.command === "outer") as Parsed;
							const inner = lines.find((l) => l.body === "inside inner") as Parsed;
							expect(inner.trace_id).toBe(outer.trace_id);
							expect(inner["process.pid"] === outer["process.pid"]).toBe(false);
							const parentSpans = await waitFor(collector.file, outer["service.instance.id"] as string, (r) => r.spans.length >= 1);
							const innerSpans = await waitFor(collector.file, inner["service.instance.id"] as string, (r) => r.spans.length >= 1);
							const outerSpan = byName(parentSpans.spans).get("outer") as Parsed;
							const innerSpan = byName(innerSpans.spans).get("inner") as Parsed;
							expect(outerSpan.parentSpanId ?? "").toBe("");
							expect([innerSpan.traceId, innerSpan.parentSpanId]).toEqual([outerSpan.traceId, outerSpan.spanId]);
							expect(inner.span_id).toBe(innerSpan.spanId);
						}),
					),
				60_000,
			);
		});

		describe(`shutdown against an endpoint that does not take the export, ${runner.name} [missing: logcheck on PATH; bun for the compiled binary]`, () => {
			// A refused export is retried until the exporter gives up, which can come before the
			// bound: a shutdown then ends early, fulfilled (metrics) or with the export error (traces).
			plain(
				"a closed port: both shutdowns end by their bound, a WARN names the failed export, the process ends after the exporter's timeout",
				() => runner.with(async (child) => void (await stall(child("stall", "1000"), await closedEndpoint()))),
				30_000,
			);

			plain(
				"a server that accepts and never answers: both shutdowns reject with a timeout at their bound, and the process ends after the exporter's timeout",
				() =>
					runner.with(async (child) => {
						const silent = await silentServer();
						try {
							const stopped = await stall(child("stall", "1000"), silent.endpoint);
							expect([stopped["stop.traces"], stopped["stop.metrics"]]).toEqual(["timeout", "timeout"]);
							expect(stopped["stop.elapsed_ms"] as number).toBeGreaterThanOrEqual(1000);
						} finally {
							await silent.close();
						}
					}),
				30_000,
			);
		});
	}
}
