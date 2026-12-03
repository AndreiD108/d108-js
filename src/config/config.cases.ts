import { z } from "zod";
import { withConfig, SAMPLE, sample, settings } from "../../test/config.ts";
import type { Suite } from "../../test/suite.ts";
import { Failure } from "../failure/failure.ts";
import { loadConfig, MAX_FILE_SIZE } from "./config.ts";

function failureOf(body: () => unknown): Failure {
	try {
		body();
	} catch (thrown) {
		if (thrown instanceof Failure) return thrown;
		throw thrown;
	}
	throw new Error("no failure");
}

const required = z.object({ key: z.string() });
const secretPin = z.object({ pin: z.number().meta({ secret: true }).optional(), keys: z.array(z.string()).meta({ secret: true }).optional() });

export function cases({ describe, test, expect }: Suite): void {
	describe("precedence", () => {
		type Case = { name: string; file?: string; env?: Record<string, string>; want: Record<string, unknown>; source: Record<string, string> };
		const table: Case[] = [
			{
				name: "neither: defaults",
				want: { workers: 4, dry_run: true, name: undefined, sync: { interval: 300_000, channels: undefined } },
				source: { workers: "default", name: "default", "sync.interval": "default" },
			},
			{
				name: "file only",
				file: `{"workers": 8, "name": "a", "dry_run": false, "sync": {"interval": "15m", "channels": ["general", "ops"]}}`,
				want: { workers: 8, name: "a", dry_run: false, sync: { interval: 900_000, channels: ["general", "ops"] } },
				source: { workers: "file", dry_run: "file", "sync.interval": "file", "sync.channels": "file" },
			},
			{
				name: "env only",
				env: { SAMPLE_TOOL_WORKERS: "2", SAMPLE_TOOL_SYNC_CHANNELS: "x, y" },
				want: { workers: 2, sync: { interval: 300_000, channels: ["x", "y"] } },
				source: { workers: "env SAMPLE_TOOL_WORKERS", "sync.channels": "env SAMPLE_TOOL_SYNC_CHANNELS", "sync.interval": "default" },
			},
			{
				name: "both: the variable wins",
				file: `{"workers": 8, "sync": {"interval": "15m"}}`,
				env: { SAMPLE_TOOL_WORKERS: "2" },
				want: { workers: 2, sync: { interval: 900_000 } },
				source: { workers: "env SAMPLE_TOOL_WORKERS", "sync.interval": "file" },
			},
			{
				name: "explicit zero, false and empty in the file are kept over the defaults",
				file: `{"workers": 0, "dry_run": false, "name": "", "sync": {"interval": "0s"}}`,
				want: { workers: 0, dry_run: false, name: "", sync: { interval: 0 } },
				source: { workers: "file", dry_run: "file", name: "file", "sync.interval": "file" },
			},
			{
				name: "a map from an object",
				file: `{"labels": {"team": "ops", "tier": 1}}`,
				want: { labels: { team: "ops", tier: "1" } },
				source: { labels: "file" },
			},
			{
				name: "a map from a variable",
				env: { SAMPLE_TOOL_LABELS: "team: ops, tier:1" },
				want: { labels: { team: "ops", tier: "1" } },
				source: { labels: "env SAMPLE_TOOL_LABELS" },
			},
			{
				name: "null is not set",
				file: `{"workers": null, "sync": null}`,
				want: { workers: 4, sync: { interval: 300_000 } },
				source: { workers: "default" },
			},
			{
				name: "one decoder for both sources: a string in the file, a number for a string setting",
				file: `{"workers": "8", "name": 12345678901234567890, "dry_run": "F"}`,
				want: { workers: 8, name: "12345678901234567890", dry_run: false },
				source: { workers: "file", name: "file" },
			},
			{
				name: "an empty value is the zero of its kind, from either source",
				file: `{"workers": "", "dry_run": ""}`,
				env: { SAMPLE_TOOL_LABELS: "" },
				want: { workers: 0, dry_run: false, labels: {} },
				source: { workers: "file", dry_run: "file", labels: "env SAMPLE_TOOL_LABELS" },
			},
			{
				name: "an empty variable is set: it clears a string and a list",
				file: `{"name": "a", "sync": {"channels": ["x"]}}`,
				env: { SAMPLE_TOOL_NAME: "", SAMPLE_TOOL_SYNC_CHANNELS: "" },
				want: { name: "", sync: { interval: 300_000, channels: [] } },
				source: { name: "env SAMPLE_TOOL_NAME", "sync.channels": "env SAMPLE_TOOL_SYNC_CHANNELS" },
			},
		];
		for (const c of table) {
			test(c.name, async () => {
				await withConfig(c.file, c.env ?? {}, async () => {
					const got = loadConfig(SAMPLE, sample) as unknown as Record<string, unknown>;
					for (const [key, want] of Object.entries(c.want)) {
						if (typeof want === "object" && want !== null && !Array.isArray(want)) {
							for (const [k, w] of Object.entries(want)) expect([key, k, (got[key] as Record<string, unknown> | undefined)?.[k]]).toEqual([key, k, w]);
						} else {
							expect([key, got[key]]).toEqual([key, want]);
						}
					}
					const s = await settings();
					for (const [key, want] of Object.entries(c.source)) expect([key, s?.[key]?.source]).toEqual([key, want]);
				});
			});
		}

		test("a required setting is met by the file", async () => {
			await withConfig(`{"key": "k"}`, {}, async () => {
				expect(loadConfig(SAMPLE, required)).toEqual({ key: "k" });
			});
		});

		test("a missing file is fine", async () => {
			await withConfig(undefined, {}, async () => {
				expect(loadConfig(SAMPLE, sample).workers).toBe(4);
			});
		});

		test("a file at the size cap loads", async () => {
			await withConfig(`{"name": "${"a".repeat(MAX_FILE_SIZE - 12)}"}`, {}, async () => {
				expect(loadConfig(SAMPLE, sample).name).toHaveLength(MAX_FILE_SIZE - 12);
			});
		});
	});

	describe("prefix", () => {
		test("off: the bare names are read", async () => {
			await withConfig(undefined, { WORKERS: "3", SAMPLE_TOOL_WORKERS: "7" }, async () => {
				expect(loadConfig(SAMPLE, sample, { prefix: "" }).workers).toBe(3);
				expect((await settings())?.workers?.source).toBe("env WORKERS");
			});
		});

		test("given without the underscore: MT reads MT_WORKERS", async () => {
			await withConfig(undefined, { MT_WORKERS: "5", SAMPLE_TOOL_WORKERS: "7" }, async () => {
				expect(loadConfig(SAMPLE, sample, { prefix: "MT" }).workers).toBe(5);
			});
		});

		test("the identity's prefix names the variables and the folder", async () => {
			await withConfig(undefined, { MT_WORKERS: "6", SAMPLE_TOOL_WORKERS: "7" }, async () => {
				expect(loadConfig({ name: "sample-tool", prefix: "MT" }, sample).workers).toBe(6);
			});
		});

		test("a trailing underscore throws a TypeError", async () => {
			await withConfig(undefined, {}, async () => {
				const thrown = (() => {
					try {
						loadConfig(SAMPLE, sample, { prefix: "MT_" });
					} catch (e) {
						return e;
					}
				})();
				expect(thrown).toBeInstanceOf(TypeError);
				expect((thrown as Error).message).toContain("without the trailing underscore");
			});
		});
	});

	describe("failures", () => {
		type Case = { name: string; file?: string; env?: Record<string, string>; schema?: z.ZodObject; message: string[]; next?: string[] };
		const table: Case[] = [
			{
				name: "a variable does not parse",
				env: { SAMPLE_TOOL_WORKERS: "many" },
				message: [`variable SAMPLE_TOOL_WORKERS has a bad value "many": it is not a number`],
				next: ["fix the variable SAMPLE_TOOL_WORKERS"],
			},
			{
				name: "a nested variable does not parse",
				env: { SAMPLE_TOOL_SYNC_INTERVAL: "soon" },
				message: ["variable SAMPLE_TOOL_SYNC_INTERVAL", "must be a duration"],
			},
			{ name: "a schema check fails", env: { SAMPLE_TOOL_WORKERS: "1.5" }, schema: z.object({ workers: z.number().int() }), message: ["variable SAMPLE_TOOL_WORKERS", "expected int"] },
			{ name: "a schema with a secret setting names the check only", env: { SAMPLE_TOOL_WORKERS: "1.5" }, message: ["variable SAMPLE_TOOL_WORKERS has a bad value \"1.5\": it fails the check invalid_type"] },
			{
				name: "a file value does not parse",
				file: `{"sync": {"interval": "soon"}}`,
				message: ["key sync.interval in ", "config.json", "must be a duration"],
				next: ["fix key sync.interval in "],
			},
			{ name: "a map item without the separator", env: { SAMPLE_TOOL_LABELS: "a" }, message: [`map item "a" has no ":"`] },
			{ name: "a file value of the wrong shape", file: `{"workers": {"n": 1}}`, message: ["key workers in ", "expected a value, got an object"] },
			{ name: "a list item with the delimiter", file: `{"sync": {"channels": ["a,b"]}}`, message: ["key sync.channels in ", `"a,b"`, "delimiter"] },
			{ name: "a list inside a list", file: `{"sync": {"channels": [["a"]]}}`, message: ["list item must be a string, number or boolean"] },
			{ name: "the file is not JSON", file: `{"workers": `, message: ["config.json is not a JSON object: it is not valid JSON"] },
			{ name: "the file is a JSON list", file: "[1]", message: ["config.json is not a JSON object: it is a list"] },
			{ name: "the file is null", file: "null", message: ["config.json is not a JSON object: it is null"] },
			{ name: "content after the object", file: "{} }", message: ["config.json is not a JSON object"] },
			{
				name: "an unknown key and a group that is not an object",
				file: `{"worker": 1, "sync": 5, "extra": {"x": 1}}`,
				message: ["key extra is no setting; key sync must be an object; key worker is no setting"],
				next: ["fix the keys in the file"],
			},
			{ name: "an unknown nested key", file: `{"sync": {"intervals": "5m"}}`, message: ["key sync.intervals is no setting"] },
			{
				name: "a required setting is missing",
				schema: required,
				message: ["setting key is required"],
				next: ["set key key in ", "config.json", "SAMPLE_TOOL_KEY"],
			},
			{ name: "a dotted top-level key", file: `{"sync.interval": "15m"}`, message: [`key sync.interval must be nested: "sync": {"interval": ...}`] },
			{ name: "a dotted nested key", file: `{"sync": {"a.b": 1}}`, message: [`key sync.a.b must be nested: "a": {"b": ...}`] },
			{ name: "a file over the size cap", file: `{"name": "${"a".repeat(MAX_FILE_SIZE - 11)}"}`, message: ["config.json is larger than 1 MiB"] },
			{
				name: "a group check over two settings",
				schema: z.object({ a: z.number().optional(), b: z.number().optional() }).refine((v) => v.a === undefined || v.b !== undefined, "b goes with a"),
				file: `{"a": 1}`,
				message: ["settings do not fit together: b goes with a"],
			},
		];
		for (const c of table) {
			test(c.name, async () => {
				await withConfig(c.file, c.env ?? {}, async () => {
					const failure = failureOf(() => loadConfig(SAMPLE, c.schema ?? sample));
					expect(failure.class).toBe("usage");
					for (const part of c.message) expect(failure.message).toContain(part);
					for (const part of c.next ?? []) expect(failure.nextStep).toContain(part);
				});
			});
		}

		test("a variable's failure carries its value in details; a file's names the file", async () => {
			await withConfig(`{"dry_run": "yes"}`, { SAMPLE_TOOL_WORKERS: "many" }, async (path) => {
				expect(failureOf(() => loadConfig(SAMPLE, sample)).details).toEqual({ key: "workers", variable: "SAMPLE_TOOL_WORKERS", value: "many" });
				delete process.env.SAMPLE_TOOL_WORKERS;
				expect(failureOf(() => loadConfig(SAMPLE, sample)).details).toEqual({ key: "dry_run", variable: "SAMPLE_TOOL_DRY_RUN", file: path });
			});
		});

		test("a default that does not parse is internal", async () => {
			await withConfig(undefined, {}, async () => {
				const failure = failureOf(() => loadConfig(SAMPLE, z.object({ n: z.number().prefault("x" as never) })));
				expect([failure.class, failure.message]).toEqual(["internal", "the default of setting n does not parse: Invalid input: expected number, received string"]);
			});
		});
	});

	describe("a secret value is in no failure", () => {
		test("a non-custom check on another setting whose message quotes the secret", async () => {
			const schema = z
				.object({ code: z.string().meta({ secret: true }), other: z.string() })
				.superRefine((v, ctx) => ctx.addIssue({ code: "too_small", origin: "string", minimum: 9, path: ["other"], input: v, message: `too small next to ${v.code}` }));
			await withConfig(`{"code": "zq9-s3cret", "other": "y"}`, {}, async (path) => {
				const failure = failureOf(() => loadConfig(SAMPLE, schema));
				expect(failure.message).toBe(`key other in ${path} has a bad value "y": it fails the check too_small`);
				expect(JSON.stringify(await settings())).not.toContain("zq9");
			});
		});

		const value = "not-a-number-s3cret";
		const table: { name: string; file?: string; env?: Record<string, string>; message: string }[] = [
			{ name: "from the environment", env: { SAMPLE_TOOL_PIN: value }, message: "variable SAMPLE_TOOL_PIN has a bad value: it does not parse as number" },
			{ name: "from the file", file: `{"pin": "${value}"}`, message: "has a bad value: it does not parse as number" },
			{ name: "a file list item with the delimiter", file: `{"keys": ["${value},x"]}`, message: "the value has the wrong shape or an item contains the delimiter" },
			{ name: "a file value of the wrong shape", file: `{"keys": [{"v": "${value}"}]}`, message: "the value has the wrong shape" },
			{ name: "a schema check", env: { SAMPLE_TOOL_PIN: "-5" }, message: "variable SAMPLE_TOOL_PIN has a bad value: it fails the check too_small" },
			{ name: "a check whose message quotes the value", env: { SAMPLE_TOOL_CODE: value }, message: "variable SAMPLE_TOOL_CODE has a bad value: it fails the check custom" },
			{ name: "a group check whose message quotes the values", file: `{"code": "x${value}"}`, message: "settings do not fit together: the check custom fails" },
			{ name: "a group check on another setting whose message quotes the secret", file: `{"code": "abc", "other": "x"}`, message: `key other in ` },
			{ name: "a file that is not JSON around the value", file: `{"pin": ${value}}`, message: "is not a JSON object: it is not valid JSON" },
		];
		const schema = z
			.object({
				...secretPin.shape,
				pin: z.number().min(0).meta({ secret: true }).optional(),
				code: z
					.string()
					.meta({ secret: true })
					.refine((v) => !v.startsWith("not-"), { error: (iss) => `bad code ${String(iss.input)}` })
					.optional(),
				other: z.string().optional(),
			})
			.refine((v) => v.code === undefined || v.code.length < 5, { error: (iss) => `bad settings ${JSON.stringify(iss.input)}` })
			.refine((v) => v.other === undefined || v.code === undefined, { path: ["other"], error: (iss) => `other goes not with ${JSON.stringify(iss.input)}` });
		for (const c of table) {
			test(c.name, async () => {
				await withConfig(c.file, c.env ?? {}, async () => {
					const failure = failureOf(() => loadConfig(SAMPLE, schema));
					expect(failure.class).toBe("usage");
					expect(failure.message).toContain(c.message);
					const text = JSON.stringify([failure.message, failure.nextStep, failure.details, String(failure.cause)]);
					expect(text).not.toContain(value);
					expect(failure.message).not.toMatch(/[ "]-5/);
					expect(failure.cause).toBeUndefined();
					expect((await settings())?.error?.value).toBe(failure.message);
				});
			});
		}
	});
}
