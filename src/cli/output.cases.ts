import { closeSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { classOf, Failure } from "../failure/failure.ts";
import type { Suite } from "../../test/suite.ts";
import { withTempDir } from "../../test/helpers.ts";
import { fdWriter, formatList, newOutput } from "./output.ts";

function sink(): { writes: string[]; write(chunk: string): void } {
	const writes: string[] = [];
	return { writes, write: (chunk) => writes.push(chunk) };
}

function thrownBy(body: () => void): unknown {
	try {
		body();
	} catch (thrown) {
		return thrown;
	}
	return undefined;
}

export function cases({ describe, test, expect }: Suite): void {
	describe("Output", () => {
		test("json writes one compact line in one write; a second call is internal and writes nothing", () => {
			const s = sink();
			const out = newOutput(s, "json");
			out.json({ a: [1, "x"], b: null });
			const second = thrownBy(() => out.json({ n: 2 }));
			expect([s.writes, classOf(second)]).toEqual([['{"a":[1,"x"],"b":null}\n'], "internal"]);
		});

		test("jsonl and text write each call at once", () => {
			const s = sink();
			const out = newOutput(s, "jsonl");
			out.jsonl({ n: 1 });
			out.jsonl("two");
			out.text("as is");
			expect([out.format, s.writes]).toEqual(["jsonl", ['{"n":1}\n', '"two"\n', "as is"]]);
		});

		test("a value with no JSON form is internal and writes nothing; json can be called again after it", () => {
			const circular: Record<string, unknown> = {};
			circular.self = circular;
			for (const value of [circular, 1n, undefined, () => 0]) {
				const s = sink();
				const out = newOutput(s, "json");
				const thrown = thrownBy(() => out.json(value));
				expect([thrown instanceof Failure, classOf(thrown), s.writes]).toEqual([true, "internal", []]);
				out.json({ ok: true });
				expect(s.writes).toEqual(['{"ok":true}\n']);
			}
			expect(classOf(thrownBy(() => newOutput(sink(), "jsonl").jsonl(1n)))).toBe("internal");
		});

		test("a writer that throws is internal with the error as cause", () => {
			const broken = new Error("EPIPE: broken pipe");
			const out = newOutput(
				{
					write() {
						throw broken;
					},
				},
				"text",
			);
			const thrown = thrownBy(() => out.text("x"));
			expect([classOf(thrown), (thrown as Failure).message, (thrown as Failure).cause]).toEqual(["internal", "writing the result to stdout failed: EPIPE: broken pipe", broken]);
		});

		test("formatList marks the first format as the default", () => {
			expect(formatList(["text", "json"])).toBe("text (default), json");
			expect(formatList(["json"])).toBe("json (default)");
		});
	});

	describe("fdWriter", () => {
		test("has written every byte when write returns", async () => {
			await withTempDir(async (dir) => {
				const file = join(dir, "out");
				const fd = openSync(file, "w");
				try {
					const big = `${"é".repeat(300_000)}\n`;
					fdWriter(fd).write("first ");
					fdWriter(fd).write(big);
					expect(readFileSync(file, "utf8")).toBe(`first ${big}`);
				} finally {
					closeSync(fd);
				}
			});
		});

		test("an error other than a full pipe is thrown", () => {
			expect((thrownBy(() => fdWriter(987_654).write("x")) as NodeJS.ErrnoException).code).toBe("EBADF");
		});
	});
}
