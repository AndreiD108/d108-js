import { z } from "zod";
import { SAMPLE, sample, settings, withConfig } from "../../test/config.ts";
import type { Suite } from "../../test/suite.ts";
import { Failure } from "../failure/failure.ts";
import { duration, loadConfig } from "./config.ts";

function failed(body: () => unknown): Failure {
	try {
		body();
	} catch (thrown) {
		if (thrown instanceof Failure) return thrown;
		throw thrown;
	}
	throw new Error("no failure");
}

export function cases({ describe, test, expect }: Suite): void {
	describe("doctor section settings", () => {
		test("each setting's value and source; a secret as set; lists, maps and durations written out", async () => {
			await withConfig(`{"token": "s3cret", "labels": {"b": "2", "a": "1"}, "sync": {"channels": ["general", "ops"]}}`, {}, async () => {
				const cfg = loadConfig(SAMPLE, sample);
				const got = await settings();
				const want: Record<string, [string, string]> = {
					workers: ["4", "default"],
					name: ["", "default"],
					dry_run: ["true", "default"],
					token: ["set", "file"],
					labels: ["a=1, b=2", "file"],
					"sync.interval": ["5m0s", "default"],
					"sync.channels": ["general, ops", "file"],
				};
				expect(Object.keys(got ?? {})).toEqual(Object.keys(want));
				for (const [key, [value, source]] of Object.entries(want)) expect([key, got?.[key]?.value, got?.[key]?.source]).toEqual([key, value, source]);
				expect(JSON.stringify(got)).not.toContain("s3cret");
				cfg.workers = 9;
				expect((await settings())?.workers?.value).toBe("4");
			});
		});

		test("an unset secret is unset; an empty one too", async () => {
			await withConfig(undefined, { SAMPLE_TOOL_TOKEN: "" }, async () => {
				loadConfig(SAMPLE, sample);
				expect([(await settings())?.token?.value, (await settings())?.token?.source]).toEqual(["unset", "env SAMPLE_TOOL_TOKEN"]);
			});
			await withConfig(undefined, {}, async () => {
				loadConfig(SAMPLE, sample);
				expect((await settings())?.token?.value).toBe("unset");
			});
		});

		test("a group marked secret hides every setting in it", async () => {
			const schema = z.object({ auth: z.object({ user: z.string().optional(), pass: z.string().optional() }).meta({ secret: true }) });
			await withConfig(`{"auth": {"user": "u"}}`, {}, async () => {
				loadConfig(SAMPLE, schema);
				const got = await settings();
				expect([got?.["auth.user"]?.value, got?.["auth.pass"]?.value]).toEqual(["set", "unset"]);
			});
		});

		test("a secret mark survives checks added after it and wrappers around it", async () => {
			const schema = z.object({ pin: z.string().meta({ secret: true }).min(2).default("00") });
			await withConfig(`{"pin": "1234"}`, {}, async () => {
				loadConfig(SAMPLE, schema);
				expect((await settings())?.pin?.value).toBe("set");
			});
		});

		test("each setting's schema runs once: doctor shows the value loadConfig returns", async () => {
			let n = 0;
			const schema = z.object({ stamp: z.string().default(() => String(++n)), size: z.number().transform((v) => v + ++n) });
			await withConfig(`{"size": 10}`, {}, async () => {
				const cfg = loadConfig(SAMPLE, schema);
				expect([cfg.stamp, cfg.size, n]).toEqual(["1", 12, 2]);
				const got = await settings();
				expect([got?.stamp?.value, got?.size?.value]).toEqual(["1", "12"]);
			});
		});

		test("durations in Go's form", async () => {
			const schema = z.object({ a: duration(), b: duration(), c: duration(), d: duration().default(0) });
			await withConfig(`{"a": "1h", "b": "1.5s", "c": "300ms"}`, {}, async () => {
				expect(loadConfig(SAMPLE, schema)).toEqual({ a: 3_600_000, b: 1500, c: 300, d: 0 });
				const got = await settings();
				expect([got?.a?.value, got?.b?.value, got?.c?.value, got?.d?.value]).toEqual(["1h0m0s", "1.5s", "300ms", "0s"]);
			});
		});

		test("a failed load keeps the settings before the failed one, then the error item", async () => {
			await withConfig(`{"workers": 2, "name": "x", "dry_run": "yes"}`, {}, async () => {
				const failure = failed(() => loadConfig(SAMPLE, sample));
				expect(failure.class).toBe("usage");
				const got = await settings();
				expect(Object.keys(got ?? {})).toEqual(["workers", "name", "error"]);
				expect([got?.workers?.value, got?.workers?.source, got?.name?.value]).toEqual(["2", "file", "x"]);
				expect([got?.error?.value, got?.error?.note]).toEqual([failure.message, failure.nextStep]);
			});
		});

		test("a file that fails leaves the error item alone", async () => {
			await withConfig("[1]", {}, async () => {
				const failure = failed(() => loadConfig(SAMPLE, sample));
				const got = await settings();
				expect(Object.keys(got ?? {})).toEqual(["error"]);
				expect(got?.error?.value).toBe(failure.message);
			});
		});

		test("a group check that fails on a setting lists the settings before it", async () => {
			const schema = z.object({ a: z.number(), b: z.number() }).refine((v) => v.b > v.a, { message: "b must be over a", path: ["b"] });
			await withConfig(`{"a": 2, "b": 1}`, {}, async (path) => {
				const failure = failed(() => loadConfig(SAMPLE, schema));
				expect(failure.message).toBe(`key b in ${path} has a bad value "1": b must be over a`);
				expect(Object.keys((await settings()) ?? {})).toEqual(["a", "error"]);
			});
		});

		test("a second load replaces the section", async () => {
			await withConfig(`{"workers": 2}`, {}, async () => {
				loadConfig(SAMPLE, sample);
				loadConfig(SAMPLE, z.object({ workers: z.number() }));
				expect(Object.keys((await settings()) ?? {})).toEqual(["workers"]);
			});
		});
	});
}
