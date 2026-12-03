import { z } from "zod";
import type { Suite } from "../../test/suite.ts";
import { duration } from "./config.ts";
import { fieldsOf } from "./fields.ts";

function thrown(body: () => unknown): unknown {
	try {
		body();
	} catch (e) {
		return e;
	}
	return undefined;
}

export function cases({ describe, test, expect }: Suite): void {
	describe("fields of a schema", () => {
		test("keys, variable names, kinds and marks in declaration order", () => {
			const schema = z.object({
				workers: z.number().default(4),
				dry_run: z.boolean(),
				mode: z.enum(["a", "b"]),
				fixed: z.literal("x"),
				token: z.string().meta({ secret: true }).optional(),
				sync: z.object({ interval: duration(), channels: z.array(z.number()), labels: z.record(z.string(), z.boolean()) }),
				auth: z.object({ inner: z.object({ pass: z.string() }) }).meta({ secret: true }),
			});
			const got = fieldsOf(schema, "APP_").map((f) => [f.key, f.name, JSON.stringify(f.kind), f.secret, f.duration]);
			expect(got).toEqual([
				["workers", "APP_WORKERS", `{"type":"number"}`, false, false],
				["dry_run", "APP_DRY_RUN", `{"type":"boolean"}`, false, false],
				["mode", "APP_MODE", `{"type":"string"}`, false, false],
				["fixed", "APP_FIXED", `{"type":"string"}`, false, false],
				["token", "APP_TOKEN", `{"type":"string"}`, true, false],
				["sync.interval", "APP_SYNC_INTERVAL", `{"type":"string"}`, false, true],
				["sync.channels", "APP_SYNC_CHANNELS", `{"type":"list","item":{"type":"number"}}`, false, false],
				["sync.labels", "APP_SYNC_LABELS", `{"type":"map","value":{"type":"boolean"}}`, false, false],
				["auth.inner.pass", "APP_AUTH_INNER_PASS", `{"type":"string"}`, true, false],
			]);
		});

		const bad: [string, z.ZodType, string][] = [
			["not an object", z.string(), "must be a z.object"],
			["a camelCase key", z.object({ dryRun: z.boolean() }), "^[a-z][a-z0-9_]*$"],
			["a union", z.object({ a: z.union([z.string(), z.number()]) }), "zod type union is not supported"],
			["a nullable", z.object({ a: z.string().nullable() }), "zod type nullable"],
			["a numeric enum", z.object({ a: z.literal(1) }), "zod type literal"],
			["a list of lists", z.object({ a: z.array(z.array(z.string())) }), "a list item of zod type array"],
			["a map of objects", z.object({ a: z.record(z.string(), z.object({ b: z.string() })) }), "a map value of zod type object"],
			["an optional group", z.object({ g: z.object({ a: z.string() }).optional() }), "group g must be a plain z.object"],
			["an empty group", z.object({ g: z.object({}) }), "group g has no settings"],
			["two keys on one variable", z.object({ sync_interval: z.string(), sync: z.object({ interval: z.string() }) }), "both read the variable APP_SYNC_INTERVAL"],
		];
		for (const [name, schema, message] of bad) {
			test(`a schema it cannot use throws a TypeError: ${name}`, () => {
				const e = thrown(() => fieldsOf(schema, "APP_"));
				expect(e).toBeInstanceOf(TypeError);
				expect((e as Error).message).toContain(message);
			});
		}
	});
}
