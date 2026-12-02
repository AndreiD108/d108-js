// The child process of otel.cases.ts: tracing, metrics and units of work in a process of its
// own, sending to OTEL_EXPORTER_OTLP_ENDPOINT, its lines on stdout (LOG_OUTPUT=stdout).
//
//	otel-child.ts tree            a command (TRACEPARENT from the environment) over 24 parallel
//	                              commands, each with a request inside; a counter and a histogram
//	otel-child.ts flush           a counter and a histogram, both providers' forceFlush, exit with no shutdown
//	otel-child.ts stall <ms>      one unit, then both shutdowns with a bound of <ms>
//	otel-child.ts parent          a command that runs OTEL_CHILD_CMD (a JSON array) with childEnv()
//	otel-child.ts inner           one command, as the process parent runs
import { spawn } from "node:child_process";
import { metrics, type ProxyTracerProvider, trace } from "@opentelemetry/api";
import type { MeterProvider } from "@opentelemetry/sdk-metrics";
import type { TracerProvider } from "@opentelemetry/sdk-trace";
import type { Identity } from "../../src/identity/identity.ts";
import { newUlid } from "../../src/identity/ulid.ts";
import { createLogger, type Logger } from "../../src/logging/logging.ts";
import { setupMetrics } from "../../src/metrics/metrics.ts";
import { setupTracing, type Shutdown } from "../../src/tracing/tracing.ts";
import { childEnv, command, request } from "../../src/work/work.ts";

const [mode = "", ...args] = process.argv.slice(2);
const id: Identity = { name: "otelchild", version: "2.3.4", instanceId: newUlid(), pid: process.pid, prefix: "" };
const log = createLogger(id);

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Both shutdowns with one bound; how each ended and how long the two took, as attributes. */
async function stop(shutdowns: Shutdown[], timeoutMs: number): Promise<Record<string, unknown>> {
	const started = performance.now();
	const [traces, meters] = await Promise.allSettled(shutdowns.map((shutdown) => shutdown(timeoutMs)));
	const of = (result: PromiseSettledResult<void> | undefined) =>
		result?.status === "fulfilled" ? "ok" : ((result?.reason as { class?: string } | undefined)?.class ?? String(result?.reason));
	return { "stop.traces": of(traces), "stop.metrics": of(meters), "stop.elapsed_ms": Math.round(performance.now() - started) };
}

function setup(logger: Logger): Shutdown[] {
	return [setupTracing(id, { logger }), setupMetrics(id, { logger })];
}

switch (mode) {
	case "tree": {
		const shutdowns = setup(log);
		const meter = metrics.getMeter("otelchild");
		const items = meter.createCounter("otelchild.items");
		const sizes = meter.createHistogram("otelchild.size");
		await command(
			"tree",
			[],
			async () => {
				await Promise.all(
					Array.from({ length: 24 }, (_, i) =>
						command(`task-${i}`, [], async () => {
							await sleep(Math.random() * 20);
							log.info("task", { i });
							items.add(1);
							await request(
								`child-${i}`,
								async () => {
									await sleep(Math.random() * 20);
									log.info("child", { i });
								},
								{ traceparent: childEnv().TRACEPARENT },
							);
						}),
					),
				);
				sizes.record(42);
			},
			{ logger: log },
		);
		log.info("stopped", await stop(shutdowns, 5000));
		break;
	}
	case "flush": {
		setup(log);
		const meter = metrics.getMeter("otelchild");
		meter.createCounter("otelchild.items").add(3);
		meter.createHistogram("otelchild.size").record(7);
		const [traces, meters] = await Promise.allSettled([
			((trace.getTracerProvider() as ProxyTracerProvider).getDelegate() as TracerProvider).forceFlush(),
			(metrics.getMeterProvider() as MeterProvider).forceFlush(),
		]);
		log.info("flushed", { "flush.traces": traces?.status === "fulfilled" ? "ok" : String(traces?.reason), "flush.metrics": meters?.status === "fulfilled" ? "ok" : String(meters?.reason) });
		process.exit(0);
		break;
	}
	case "stall": {
		const shutdowns = setup(log);
		metrics.getMeter("otelchild").createCounter("otelchild.items").add(1);
		await command("stall", [], () => log.info("inside"), { logger: log });
		log.info("stopped", await stop(shutdowns, Number(args[0])));
		break;
	}
	case "parent": {
		const shutdowns = setup(log);
		await command(
			"outer",
			[],
			async () => {
				const [file = "", ...rest] = JSON.parse(process.env.OTEL_CHILD_CMD ?? "[]") as string[];
				const code = await new Promise<number | null>((resolve, reject) => {
					const child = spawn(file, rest, { env: { ...process.env, ...childEnv() }, stdio: ["ignore", "inherit", "inherit"] });
					child.on("error", reject);
					child.on("close", resolve);
				});
				log.info("inner exited", { exit_code: code });
			},
			{ logger: log },
		);
		log.info("stopped", await stop(shutdowns, 5000));
		break;
	}
	case "inner": {
		const shutdowns = setup(log);
		await command("inner", [], () => log.info("inside inner"), { logger: log });
		log.info("stopped", await stop(shutdowns, 5000));
		break;
	}
	default:
		process.exitCode = 2;
}
