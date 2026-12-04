import { diag } from "@opentelemetry/api";
import { type AddressInfo, createServer } from "node:net";
import { type ExportResult, ExportResultCode, globalErrorHandler } from "@opentelemetry/core";
import { rejection, withEnv } from "../../../test/helpers.ts";
import { capture, GOLDEN, parse } from "../../../test/logs.ts";
import { closedEndpoint } from "../../../test/otel.ts";
import type { Suite } from "../../../test/suite.ts";
import { Failure } from "../../failure/failure.ts";
import { withLogger } from "../../logging/logging.ts";
import { enabled, failFastWhenRefused, installDiagnostics, resourceFor, signalUrl, usesDefault } from "./otel.ts";
import { boundedShutdown } from "./shutdown.ts";

export function cases({ describe, test, expect }: Suite): void {
	describe("resourceFor", () => {
		test("carries the identity over the SDK's defaults and OTEL_RESOURCE_ATTRIBUTES", () => {
			const resource = withEnv({ OTEL_RESOURCE_ATTRIBUTES: "deployment.environment=test,service.name=other" }, () => resourceFor(GOLDEN));
			const attrs = resource.attributes;
			expect([attrs["service.name"], attrs["service.version"], attrs["service.instance.id"], attrs["process.pid"]]).toEqual([
				GOLDEN.name,
				GOLDEN.version,
				GOLDEN.instanceId,
				GOLDEN.pid,
			]);
			expect(attrs["deployment.environment"]).toBe("test");
			expect(attrs["telemetry.sdk.language"]).toBe("nodejs");
			expect(typeof attrs["telemetry.sdk.version"]).toBe("string");
		});
	});

	test("enabled unless OTEL_SDK_DISABLED is true in any case", () => {
		for (const [value, want] of [[undefined, true], ["", true], ["false", true], ["1", true], ["true", false], [" TRUE ", false]] as const) {
			expect([value, enabled({ OTEL_SDK_DISABLED: value })]).toEqual([value, want]);
		}
	});

	test("signalUrl: the signal's own variable as is, else the endpoint or the default with /v1/<signal>, trailing slashes cut", () => {
		expect(signalUrl("traces", {})).toBe("http://127.0.0.1:4318/v1/traces");
		expect(signalUrl("traces", { OTEL_EXPORTER_OTLP_ENDPOINT: "" })).toBe("http://127.0.0.1:4318/v1/traces");
		expect(signalUrl("metrics", { OTEL_EXPORTER_OTLP_ENDPOINT: "http://agent:4318/base//" })).toBe("http://agent:4318/base/v1/metrics");
		const own = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://agent:4318", OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://other:4318/t" };
		expect([signalUrl("traces", own), signalUrl("metrics", own)]).toEqual(["http://other:4318/t", "http://agent:4318/v1/metrics"]);
	});

	test("usesDefault only when no endpoint variable names the signal's endpoint", () => {
		expect(usesDefault("traces", {})).toBe(true);
		expect(usesDefault("traces", { OTEL_EXPORTER_OTLP_ENDPOINT: "http://agent:4318" })).toBe(false);
		expect(usesDefault("traces", { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://agent:4318/t" })).toBe(false);
		expect(usesDefault("metrics", { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://agent:4318/t" })).toBe(true);
	});

	describe("failFastWhenRefused", () => {
		const recorder = () => {
			const sent: unknown[] = [];
			return {
				sent,
				exporter: {
					export: (items: string[], done: (r: ExportResult) => void) => {
						sent.push(items);
						done({ code: ExportResultCode.SUCCESS });
					},
				},
			};
		};
		const exportOnce = (exporter: { export: (items: string[], done: (r: ExportResult) => void) => void }) =>
			new Promise<ExportResult>((resolve) => exporter.export(["span"], resolve));

		test("a refused connection fails the export without calling the exporter", async () => {
			const { sent, exporter } = recorder();
			const started = performance.now();
			failFastWhenRefused(exporter, `${await closedEndpoint()}/v1/traces`);
			const result = await exportOnce(exporter);
			expect(performance.now() - started).toBeLessThanOrEqual(1000);
			expect([result.code, (result.error as NodeJS.ErrnoException | undefined)?.code, sent.length]).toEqual([ExportResultCode.FAILED, "ECONNREFUSED", 0]);
		});

		test("an exporter that throws fails the export instead of leaving it open", async () => {
			const server = createServer((socket) => socket.destroy());
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
			try {
				const exporter = {
					export: (_items: string[], _done: (r: ExportResult) => void): void => {
						throw new TypeError("bad batch");
					},
				};
				failFastWhenRefused(exporter, `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/traces`);
				const result = await exportOnce(exporter);
				expect([result.code, result.error?.message]).toEqual([ExportResultCode.FAILED, "bad batch"]);
			} finally {
				server.close();
			}
		});

		test("a listening endpoint gets the export", async () => {
			const server = createServer((socket) => socket.destroy());
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
			try {
				const { sent, exporter } = recorder();
				failFastWhenRefused(exporter, `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/traces`);
				const result = await exportOnce(exporter);
				expect([result.code, sent]).toEqual([ExportResultCode.SUCCESS, [["span"]]]);
			} finally {
				server.close();
			}
		});
	});

	describe("installDiagnostics", () => {
		test("the SDK's errors, warnings and failed exports become WARN lines; info and debug do not", () => {
			const { log, lines } = capture();
			try {
				installDiagnostics(GOLDEN, log);
				diag.error("export failed:", new TypeError("fetch failed"));
				diag.warn("bad value", 7);
				diag.info("ignored");
				diag.debug("ignored");
				globalErrorHandler(new Error("connect ETIMEDOUT"));
			} finally {
				diag.disable();
			}
			const all = lines.map(parse);
			expect(all.map((l) => [l.severity_text, l.body])).toEqual([
				["WARN", "otel sdk error"],
				["WARN", "otel sdk error"],
				["WARN", "otel sdk error"],
			]);
			expect([all[0]?.["exception.type"], all[0]?.["exception.message"]]).toEqual(["TypeError", "export failed: fetch failed"]);
			expect(all[1]?.["exception.message"]).toBe("bad value 7");
			expect(all[2]?.["exception.message"]).toBe("export failed: connect ETIMEDOUT");
		});

		test("a refused connection at the default endpoint is DEBUG, anywhere else WARN", () => {
			const refusedText = new Error("PeriodicExportingMetricReader: metrics export failed (error Error: connect ECONNREFUSED 127.0.0.1:4318)");
			const refusedCode = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4318"), { code: "ECONNREFUSED" });
			const levels = (env: Record<string, string | undefined>) => {
				const { log, lines } = capture({}, { LOG_LEVEL: "debug" });
				try {
					withEnv(env, () => installDiagnostics(GOLDEN, log));
					globalErrorHandler(refusedText);
					globalErrorHandler(refusedCode);
					globalErrorHandler(new Error("export failed: 400"));
				} finally {
					diag.disable();
				}
				return lines.map(parse).map((l) => l.severity_text);
			};
			const none = { OTEL_EXPORTER_OTLP_ENDPOINT: undefined, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: undefined, OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: undefined };
			expect(levels(none)).toEqual(["DEBUG", "DEBUG", "WARN"]);
			expect(levels({ ...none, OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318" })).toEqual(["WARN", "WARN", "WARN"]);
		});

		test("without a logger it writes to the unit's", () => {
			const { log, lines } = capture();
			try {
				installDiagnostics(GOLDEN, undefined);
				withLogger(log, () => diag.error("x"));
			} finally {
				diag.disable();
			}
			expect(lines).toHaveLength(1);
		});
	});

	describe("boundedShutdown", () => {
		test("fulfils when stop does, and stop runs once for every call", async () => {
			let calls = 0;
			const shutdown = boundedShutdown("provider", async () => {
				calls++;
			});
			await shutdown(100);
			await shutdown(100);
			expect(calls).toBe(1);
		});

		test("past the bound it rejects with a timeout Failure", async () => {
			const shutdown = boundedShutdown("provider", () => new Promise<void>(() => {}));
			const started = performance.now();
			const reason = await rejection(shutdown(50));
			expect(performance.now() - started).toBeLessThanOrEqual(1000);
			expect(reason).toBeInstanceOf(Failure);
			expect((reason as Failure).class).toBe("timeout");
		});

		test("a rejection of stop is passed on", async () => {
			const shutdown = boundedShutdown("provider", () => Promise.reject(new Error("export failed")));
			expect(String(await rejection(shutdown(100)))).toBe("Error: export failed");
		});
	});
}
