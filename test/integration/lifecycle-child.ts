// The child process of lifecycle.cases.ts: one scenario, named by D108_LIFECYCLE_SCENARIO, run
// through run with the app "lifecycle-test", whose folders the parent sets with testEnv.
import { metrics } from "@opentelemetry/api";
import { Failure } from "../../src/failure/failure.ts";
import type { Identity } from "../../src/identity/identity.ts";
import { newUlid } from "../../src/identity/ulid.ts";
import { type App, type AppFn, type RunOptions, run } from "../../src/lifecycle/lifecycle.ts";
import { command } from "../../src/work/work.ts";

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function aborted(signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) resolve();
		else signal.addEventListener("abort", () => resolve(), { once: true });
	});
}

/** Promises the child leaves unhandled on purpose. */
const unawaited: Promise<unknown>[] = [];

const never = () => new Promise<never>(() => {});

/** A stop step that writes one line, so the parent reads the order steps ran in. */
function logStep(app: App, name: string, error?: Error): void {
	app.onStop(name, () => {
		app.log.info("step ran", { step: name });
		if (error !== undefined) throw error;
	});
}

function selfSignal(signal: NodeJS.Signals): void {
	process.kill(process.pid, signal);
}

/** Waits for the abort, then ends as a cancelled fn does. */
async function untilStopped(app: App): Promise<never> {
	await aborted(app.signal);
	throw app.signal.reason;
}

/** One span and one metric point, so the flush has something to send. */
async function telemetry(): Promise<void> {
	await command("work", [], () => {});
	metrics.getMeter("lifecycle-test").createCounter("lifecycle_test.items").add(1);
}

type Scenario = { fn: AppFn; options?: RunOptions };

const scenarios: Record<string, Scenario> = {
	redact: {
		fn: () => {
			const tail = process.argv.slice(-3).join(" ");
			if (tail !== "--pepper pp-secret --format=json") throw new Error(`process.argv changed: ${tail}`);
		},
		options: { redactFlags: ["pepper"] },
	},
	clean: {
		fn: (app) => {
			logStep(app, "a");
			logStep(app, "b");
			logStep(app, "c");
		},
	},
	signal: {
		fn: (app) => {
			logStep(app, "a");
			selfSignal((process.env.D108_LIFECYCLE_SIGNAL ?? "SIGTERM") as NodeJS.Signals);
			return untilStopped(app);
		},
	},
	stop: {
		fn: (app) => {
			logStep(app, "db");
			app.task("worker", async (signal) => {
				app.stop();
				await aborted(signal);
				await sleep(50);
				app.log.info("worker done");
			});
			return untilStopped(app);
		},
	},
	failstep: {
		fn: (app) => {
			logStep(app, "a");
			logStep(app, "b", new Error("close failed"));
			app.onStop("c", () => Promise.reject(new TypeError("step boom")));
			throw new Failure("not_found", "no index", "run index rebuild");
		},
	},
	hang: {
		fn: (app) => {
			logStep(app, "a");
			app.onStop("slow", never);
		},
		options: { graceMs: 200 },
	},
	fnerror: {
		fn: (app) => {
			logStep(app, "a");
			throw new Error("fn boom");
		},
	},
	taskerror: {
		fn: (app) => {
			app.task("worker", () => {
				throw new Failure("remote", "upstream gone", "retry later");
			});
			return untilStopped(app);
		},
	},
	doublesigint: {
		fn: (app) => {
			app.onStop("slow", () => {
				setTimeout(() => selfSignal("SIGINT"), 100);
				return never();
			});
			selfSignal("SIGINT");
			return untilStopped(app);
		},
	},
	termthenint: {
		fn: (app) => {
			app.onStop("slow", () => {
				setTimeout(() => selfSignal("SIGINT"), 100);
				return never();
			});
			selfSignal("SIGTERM");
			return untilStopped(app);
		},
	},
	cap: {
		fn: (app) => {
			const filler = "x".repeat(200);
			for (let i = 0; i < 200; i++) app.log.info("filler", { i, data: filler });
		},
		options: { logging: { maxFileBytes: 16 << 10 } },
	},
	lateerror: {
		fn: async (app) => {
			app.task("worker", () => app.stop());
			await aborted(app.signal);
			throw new Error("listener broke");
		},
	},
	latetask: {
		fn: async (app) => {
			app.stop();
			await aborted(app.signal);
			await sleep(50);
			app.task("late", () => app.log.info("late ran"));
		},
	},
	lateonstop: {
		fn: async (app) => {
			app.stop();
			await aborted(app.signal);
			await sleep(50);
			app.onStop("late", () => app.log.info("step ran", { step: "late" }));
		},
	},
	hangafterfail: {
		fn: (app) => {
			app.onStop("slow", never);
			logStep(app, "b", new Error("close failed"));
		},
		options: { graceMs: 200 },
	},
	flush: { fn: telemetry, options: { graceMs: 300 } },
	forcedflush: {
		fn: async (app) => {
			await telemetry();
			app.onStop("slow", never);
			setTimeout(() => selfSignal("SIGINT"), 600);
		},
		options: { graceMs: 200 },
	},
	console: {
		fn: () => {
			console.log("through %s", "console", { k: "v" });
			console.error("failed:", new TypeError("bad input"));
		},
	},
	uncaught: {
		fn: (app) => {
			logStep(app, "a");
			setTimeout(() => {
				throw new RangeError("half done");
			}, 10);
			return untilStopped(app);
		},
	},
	rejection: {
		fn: (app) => {
			logStep(app, "a");
			setTimeout(() => {
				unawaited.push(Promise.reject(new Error("nobody waits")));
			}, 10);
			return untilStopped(app);
		},
	},
	crashinstop: {
		fn: async (app) => {
			await telemetry();
			logStep(app, "a");
			logStep(app, "b", new Error("close failed"));
			app.onStop("c", async () => {
				setTimeout(() => {
					throw new RangeError("during the stop");
				}, 0);
				await sleep(500);
			});
		},
	},
	crashflush: {
		fn: async (app) => {
			await telemetry();
			setTimeout(() => {
				throw new RangeError("half done");
			}, 10);
			return untilStopped(app);
		},
	},
};

const name = process.env.D108_LIFECYCLE_SCENARIO ?? "";
const scenario = scenarios[name];
if (scenario === undefined) {
	process.stderr.write(`unknown scenario ${JSON.stringify(name)}\n`);
	process.exit(99);
}
const id: Identity = { name: "lifecycle-test", version: "1.0.0", instanceId: newUlid(), pid: process.pid, prefix: "" };
run(id, scenario.fn, scenario.options);
