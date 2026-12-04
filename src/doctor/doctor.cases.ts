import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Identity } from "../identity/identity.ts";
import { DISABLED_VAR, ENDPOINT_VAR } from "../internal/otel/otel.ts";
import { createLogger } from "../logging/logging.ts";
import { withLogger } from "../logging/context.ts";
import type { Suite } from "../../test/suite.ts";
import { withEnvAsync, withTempDir } from "../../test/helpers.ts";
import { type Dial, replaceDial } from "./agentprobe.ts";
import { addSection, AGENT_PORT, buildReport, type Item, PROBE_TIMEOUT_MS, type Report, reportJson, reportText } from "./doctor.ts";

const id: Identity = { name: "tool", version: "1.2.3", instanceId: "01ARZ3NDEKTSV4RRFFQ69G5FAV", pid: 42, prefix: "" };

const CLEAN: Record<string, string | undefined> = {
	LOG_LEVEL: undefined,
	TOOL_LOG_LEVEL: undefined,
	LOG_OUTPUT: undefined,
	TOOL_LOG_OUTPUT: undefined,
	TOOL_LOGS_DIR: undefined,
	TOOL_STATE_DIR: undefined,
	JOURNAL_STREAM: undefined,
	[ENDPOINT_VAR]: undefined,
	OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: undefined,
};

const refused: Dial = () => Promise.reject(new Error("connection refused"));

async function build(env: Record<string, string | undefined> = {}, dial: Dial = refused, who: Identity = id): Promise<Report> {
	const restore = replaceDial(dial);
	try {
		return await withEnvAsync({ ...CLEAN, ...env }, () => buildReport(who));
	} finally {
		restore();
	}
}

function section(report: Report, name: string): Record<string, Item> {
	const found = report.sections.find((s) => s.name === name);
	return Object.fromEntries((found?.items ?? []).map((it) => [it.key, it]));
}

export function cases({ describe, test, expect }: Suite): void {
	describe("logging section", () => {
		test("follows the environment: the variable that set each value is its source", async () => {
			const s = section(await build({ TOOL_LOG_OUTPUT: "stderr", LOG_LEVEL: "debug" }), "logging");
			expect([s.output?.value, s.output?.source, s.level?.value, s.level?.source]).toEqual(["stderr", "TOOL_LOG_OUTPUT", "debug", "LOG_LEVEL"]);
			expect(s.file).toBeUndefined();
			expect(s.level?.note).toContain("TOOL_LOG_LEVEL");
		});

		test("the file item names today's file under the log folder", async () => {
			await withTempDir(async (dir) => {
				const file = section(await build({ TOOL_LOG_OUTPUT: "file", TOOL_STATE_DIR: dir }), "logging").file?.value ?? "";
				expect(file.startsWith(join(dir, "logs", "tool.20"))).toBe(true);
				expect(file.endsWith(".jsonl")).toBe(true);
			});
		});

		test("the logger in scope wins over the environment", async () => {
			await withTempDir(async (dir) => {
				const log = createLogger(id, { output: "file", dir, level: "warn" });
				const s = section(await withLogger(log, () => build({ TOOL_LOG_OUTPUT: "stdout" })), "logging");
				expect([s.output?.value, s.output?.source, s.level?.value, s.level?.source]).toEqual(["file", "output option", "warn", "level option"]);
				expect(s.file?.value.startsWith(`${dir}/tool.`)).toBe(true);
			});
		});

		test("a logger that fell back to stderr says why", async () => {
			await withTempDir(async (dir) => {
				const file = join(dir, "notadir");
				writeFileSync(file, "");
				const log = await withEnvAsync(CLEAN, async () => createLogger(id, { output: "file", dir: join(file, "logs"), level: "error" }));
				const s = section(await withLogger(log, () => build()), "logging");
				expect(s.output?.value).toBe("stderr");
				expect(s.output?.source).toMatch(/^fallback: cannot open the log file/);
			});
		});

		test("a bad setting is an item", async () => {
			expect(section(await build({ TOOL_LOG_LEVEL: "loud" }), "logging").error?.value).toContain("loud");
		});
	});

	describe("program section", () => {
		test("names where the version came from", async () => {
			const sources: [string, string][] = [
				["1.2.3", "build"],
				["abc1234", "git checkout"],
				["abc1234-dirty", "git checkout"],
				["dev", "no BUILD_VERSION and no git checkout"],
			];
			for (const [version, source] of sources) {
				const s = section(await build({}, refused, { ...id, version }), "program");
				expect([version, s.version?.source]).toEqual([version, source]);
			}
			const s = section(await build(), "program");
			expect([s.name?.value, s.instance_id?.value, s.pid?.value]).toEqual(["tool", id.instanceId, "42"]);
		});
	});

	describe("telemetry section", () => {
		test("tracing is on to the default or the set endpoint unless disabled", async () => {
			const off = section(await build({ [DISABLED_VAR]: "true" }), "telemetry");
			expect([off.tracing?.value, off.tracing?.source]).toEqual(["off", `${DISABLED_VAR}=true`]);
			const byDefault = section(await build({ [DISABLED_VAR]: undefined }), "telemetry");
			expect([byDefault.tracing?.value, byDefault.tracing?.source]).toEqual(["on", "default http://127.0.0.1:4318"]);
			const set = section(await build({ [DISABLED_VAR]: undefined, [ENDPOINT_VAR]: "http://collector:4318" }), "telemetry");
			expect([set.tracing?.value, set.tracing?.source]).toEqual(["on", `${ENDPOINT_VAR}=http://collector:4318`]);
			const own = section(await build({ [DISABLED_VAR]: undefined, [ENDPOINT_VAR]: "http://collector:4318", OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://traces:4318/v1/traces" }), "telemetry");
			expect(own.tracing?.source).toBe("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://traces:4318/v1/traces");
		});

		test("the agent item is one dial of 127.0.0.1:4318 bounded by the probe timeout", async () => {
			const calls: [string, number, number][] = [];
			const ok = section(
				await build({}, async (host, port, timeoutMs) => {
					calls.push([host, port, timeoutMs]);
				}),
				"telemetry",
			);
			expect(calls).toEqual([["127.0.0.1", AGENT_PORT, PROBE_TIMEOUT_MS]]);
			expect([ok.agent?.value, ok.agent?.note]).toEqual(["reachable", undefined]);
			const down = section(await build(), "telemetry");
			expect(down.agent?.value).toBe("not reachable");
			expect(down.agent?.note).toContain("connection refused");
		});
	});

	describe("added sections", () => {
		test("come after telemetry in the order of their first add; a second add replaces fill", async () => {
			const removers = [
				addSection("settings", () => [{ key: "workers", value: "4", source: "default" }]),
				addSection("secrets", () => [{ key: "token", value: "stored" }]),
				addSection("settings", () => [{ key: "workers", value: "8", source: "env" }]),
			];
			try {
				const report = await build();
				expect(report.sections.map((s) => s.name)).toEqual(["program", "logging", "telemetry", "settings", "secrets"]);
				expect(section(report, "settings").workers?.value).toBe("8");
			} finally {
				for (const remove of removers) remove();
			}
			expect((await build()).sections.map((s) => s.name)).toEqual(["program", "logging", "telemetry"]);
		});

		test("a stale remover leaves the section that replaced it", async () => {
			const stale = addSection("settings", () => []);
			const current = addSection("settings", () => [{ key: "workers", value: "8" }]);
			try {
				stale();
				expect(section(await build(), "settings").workers?.value).toBe("8");
			} finally {
				current();
			}
		});
	});

	describe("rendering", () => {
		const report: Report = {
			sections: [
				{
					name: "program",
					items: [
						{ key: "name", value: "tool" },
						{ key: "version", value: "1.2.3", source: "build" },
					],
				},
				{ name: "logging", items: [{ key: "output", value: "file", source: "default", note: "set LOG_OUTPUT" }] },
			],
		};

		test("text: sections apart, items in columns, a note under its value", () => {
			expect(reportText(report)).toBe("program\n  name     tool\n  version  1.2.3  (build)\n\nlogging\n  output  file  (default)\n          set LOG_OUTPUT\n");
		});

		test("json: one object, sections and keys in report order, empty fields left out", () => {
			expect(reportJson(report)).toBe(
				'{"program":{"name":{"value":"tool"},"version":{"value":"1.2.3","source":"build"}},"logging":{"output":{"value":"file","source":"default","note":"set LOG_OUTPUT"}}}',
			);
			const ordered: Report = { sections: [{ name: "z", items: [{ key: "b", value: "1" }, { key: "a", value: "2" }] }] };
			expect(reportJson(ordered)).toBe('{"z":{"b":{"value":"1"},"a":{"value":"2"}}}');
		});
	});
}
