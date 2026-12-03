// The config cases' shared parts: Go's sample schema, a Config folder per test, the settings
// section of the doctor report.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { duration, FILE_NAME } from "../src/config/config.ts";
import { type Dial, replaceDial } from "../src/doctor/agentprobe.ts";
import { addSection, buildReport, type Item } from "../src/doctor/doctor.ts";
import type { Identity } from "../src/identity/identity.ts";
import { withEnvAsync, withTempDir } from "./helpers.ts";

export const SAMPLE: Identity = { name: "sample-tool", version: "dev", instanceId: "01ARZ3NDEKTSV4RRFFQ69G5FAV", pid: 1, prefix: "" };

export const sample = z.object({
	workers: z.number().int().default(4),
	name: z.string().optional(),
	dry_run: z.boolean().default(true),
	token: z.string().meta({ secret: true }).optional(),
	labels: z.record(z.string(), z.string()).optional(),
	sync: z.object({
		interval: duration().prefault("5m"),
		channels: z.array(z.string()).optional(),
	}),
});

const VARIABLES = ["WORKERS", "NAME", "DRY_RUN", "TOKEN", "LABELS", "SYNC_INTERVAL", "SYNC_CHANNELS", "KEY", "PIN", "KEYS", "OTHER", "CODE"];

/**
 * Runs body with its own Config folder (holding file as config.json when file is given), env
 * over a clean set of the sample's variables, and no settings section left after it.
 */
export async function withConfig(file: string | undefined, env: Record<string, string>, body: (path: string) => Promise<void>): Promise<void> {
	await withTempDir(async (dir) => {
		const config = join(dir, "config");
		mkdirSync(config);
		const path = join(config, FILE_NAME);
		if (file !== undefined) writeFileSync(path, file);
		const clean = Object.fromEntries(VARIABLES.flatMap((v) => [[`SAMPLE_TOOL_${v}`, undefined], [v, undefined]]));
		try {
			await withEnvAsync({ ...clean, SAMPLE_TOOL_CONFIG_DIR: config, ...env }, () => body(path));
		} finally {
			addSection("settings", () => [])();
		}
	});
}

const refused: Dial = () => Promise.reject(new Error("connection refused"));

/** The settings section of the report, by key; undefined when there is none. */
export async function settings(): Promise<Record<string, Item> | undefined> {
	const restore = replaceDial(refused);
	try {
		const found = (await buildReport(SAMPLE)).sections.find((s) => s.name === "settings");
		return found === undefined ? undefined : Object.fromEntries(found.items.map((it) => [it.key, it]));
	} finally {
		restore();
	}
}
