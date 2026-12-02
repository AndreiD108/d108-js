import { diag } from "@opentelemetry/api";
import { globalErrorHandler } from "@opentelemetry/core";
import { rejection, withEnv } from "../../../test/helpers.ts";
import { capture, GOLDEN, parse } from "../../../test/logs.ts";
import type { Suite } from "../../../test/suite.ts";
import { Failure } from "../../failure/failure.ts";
import { withLogger } from "../../logging/logging.ts";
import { enabled, installDiagnostics, resourceFor, signalUrl } from "./otel.ts";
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

	test("enabled is the endpoint variable set and not empty", () => {
		expect(enabled({})).toBe(false);
		expect(enabled({ OTEL_EXPORTER_OTLP_ENDPOINT: "" })).toBe(false);
		expect(enabled({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" })).toBe(true);
	});

	test("signalUrl appends /v1/<signal> to the endpoint, trailing slashes cut", () => {
		expect(signalUrl("traces", { OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" })).toBe("http://127.0.0.1:4318/v1/traces");
		expect(signalUrl("metrics", { OTEL_EXPORTER_OTLP_ENDPOINT: "http://agent:4318/base//" })).toBe("http://agent:4318/base/v1/metrics");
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
				globalErrorHandler(new Error("connect ECONNREFUSED"));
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
			expect(all[2]?.["exception.message"]).toBe("export failed: connect ECONNREFUSED");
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
