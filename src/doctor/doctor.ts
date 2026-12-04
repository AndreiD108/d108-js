// The report behind every tool's `doctor` command (contract.md section 9.2): the program, where
// the log lines go and why, the level and its source, today's log file, whether the agent answers
// on 127.0.0.1:4318, whether tracing is on. Other parts add sections with addSection: config the
// effective settings with their sources, secrets the names of the stored secrets.
import { join } from "node:path";
import { envPrefix, type Identity } from "../identity/identity.ts";
import { versionSource } from "../identity/version.ts";
import { dial } from "./agentprobe.ts";
import { DEFAULT_ENDPOINT, DISABLED_VAR, ENDPOINT_VAR, enabled } from "../internal/otel/otel.ts";
import { systemClock, utcDate } from "../logging/clock.ts";
import { currentLogger, resolveLogSettings, type Settings } from "../logging/logging.ts";

/** The host and port of the local collector's OTLP HTTP receiver, which doctor probes with one TCP connect. */
export const AGENT_HOST = "127.0.0.1";
export const AGENT_PORT = 4318;
/** How long the probe waits for the connect. */
export const PROBE_TIMEOUT_MS = 1000;

/** One line of the report: a key, its value, where the value came from, what to do when it is not what the reader wants. */
export type Item = { key: string; value: string; source?: string; note?: string };

/** A named group of items, in the order they were added. */
export type Section = { name: string; items: Item[] };

/** The sections in order: program, logging, telemetry, then the added ones in the order of their first addSection. */
export type Report = { sections: Section[] };

const added = new Map<string, () => Item[]>();

/**
 * Registers a section another part fills on every report. A second call with the same name
 * replaces fill and keeps the place. The returned function removes the section while fill is
 * still the registered one.
 */
export function addSection(name: string, fill: () => Item[]): () => void {
	added.set(name, fill);
	return () => {
		if (added.get(name) === fill) added.delete(name);
	};
}

/**
 * Makes the report for id. The logging section describes the logger in scope (currentLogger)
 * when there is one, else what the environment asks for.
 */
export async function buildReport(id: Identity): Promise<Report> {
	const settings = currentLogger()?.settings ?? resolveLogSettings(id);
	const sections = [program(id), loggingSection(id, settings), await telemetry()];
	for (const [name, fill] of added) sections.push({ name, items: fill() });
	return { sections };
}

function program(id: Identity): Section {
	return {
		name: "program",
		items: [
			{ key: "name", value: id.name },
			{ key: "version", value: id.version, source: versionSource(id.version) },
			{ key: "instance_id", value: id.instanceId, note: "service.instance.id of this run; its lines carry it" },
			{ key: "pid", value: String(id.pid) },
		],
	};
}

function loggingSection(id: Identity, s: Settings): Section {
	const prefix = envPrefix(id);
	const items: Item[] = [
		{ key: "output", value: s.output, source: s.outputSource, note: `set ${prefix}LOG_OUTPUT or LOG_OUTPUT to stdout, file or stderr` },
		{ key: "level", value: s.level, source: s.levelSource, note: `set ${prefix}LOG_LEVEL or LOG_LEVEL to debug, info, warn or error` },
	];
	if (s.output === "file") {
		const file = join(s.dir, `${id.name}.${utcDate(systemClock())}.jsonl`);
		items.push({ key: "file", value: file, note: "today's file (UTC date); the agent reads this folder" });
	}
	if (s.error !== undefined) items.push({ key: "error", value: s.error.message, note: "the tool refuses to start until this is fixed" });
	return { name: "logging", items };
}

async function telemetry(): Promise<Section> {
	const addr = `${AGENT_HOST}:${AGENT_PORT}`;
	const agent: Item = { key: "agent", value: "reachable", source: `TCP connect to ${addr}` };
	try {
		await dial(AGENT_HOST, AGENT_PORT, PROBE_TIMEOUT_MS);
	} catch (thrown) {
		const reason = thrown instanceof Error ? thrown.message : String(thrown);
		agent.value = "not reachable";
		agent.note = `no collector on ${addr}: log files stay on this machine, traces and metrics are dropped; install the agent (d108/agent/README.md). ${reason}`;
	}
	const own = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? "";
	const shared = process.env[ENDPOINT_VAR] ?? "";
	const source = own !== "" ? `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=${own}` : shared !== "" ? `${ENDPOINT_VAR}=${shared}` : `default ${DEFAULT_ENDPOINT}`;
	const tracing: Item = !enabled()
		? { key: "tracing", value: "off", source: `${DISABLED_VAR}=${process.env[DISABLED_VAR]}`, note: `unset ${DISABLED_VAR} to send spans and metrics` }
		: { key: "tracing", value: "on", source };
	return { name: "telemetry", items: [agent, tracing] };
}

/** The report for a terminal: a section name, its items as key, value, (source) in columns, a note on its own line. */
export function reportText(report: Report): string {
	return report.sections
		.map((section) => {
			const keyWidth = Math.max(0, ...section.items.map((it) => it.key.length));
			const valueWidth = Math.max(0, ...section.items.map((it) => it.value.length));
			const lines = [section.name];
			for (const it of section.items) {
				const source = it.source ? `${" ".repeat(valueWidth - it.value.length)}  (${it.source})` : "";
				lines.push(`  ${it.key.padEnd(keyWidth)}  ${it.value}${source}`);
				if (it.note) lines.push(`  ${" ".repeat(keyWidth)}  ${it.note}`);
			}
			return `${lines.join("\n")}\n`;
		})
		.join("\n");
}

/** The report as one JSON object, {"section": {"key": {"value", "source", "note"}}}, sections and keys in report order. */
export function reportJson(report: Report): string {
	const sections = report.sections.map((section) => {
		const items = section.items.map((it) => {
			const fields: Record<string, string> = { value: it.value };
			if (it.source) fields.source = it.source;
			if (it.note) fields.note = it.note;
			return `${JSON.stringify(it.key)}:${JSON.stringify(fields)}`;
		});
		return `${JSON.stringify(section.name)}:{${items.join(",")}}`;
	});
	return `{${sections.join(",")}}`;
}
