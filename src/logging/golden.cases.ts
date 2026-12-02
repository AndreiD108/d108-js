// Every case of the contract's corpus: the written line parses to exactly the expected object.
import { type Call, corpusRunner, loadCorpus } from "../../test/corpus.ts";
import { cutParts, type Parsed, parse } from "../../test/logs.ts";
import type { Suite } from "../../test/suite.ts";
import { MAX_LINE_BYTES, MIN_KEPT_BYTES } from "./truncate.ts";

const FIXED = ["timestamp", "severity_number", "severity_text", "body", "service.name", "service.version", "service.instance.id", "process.pid"];

export function cases({ describe, test, expect }: Suite): void {
	const corpus = loadCorpus();
	const run = corpusRunner(corpus);

	/** The checks of the case "oversized line is cut in the middle". */
	function checkOversized(line: string, got: Parsed, call: Call): void {
		expect(Buffer.byteLength(line)).toBeLessThanOrEqual(MAX_LINE_BYTES);
		expect([got.small, got["log.truncated"], got.body]).toEqual(["keep", true, call.msg]);
		expect(FIXED.filter((key) => !(key in got))).toEqual([]);
		const input = "a".repeat(100_000);
		const { head, tail, removed } = cutParts(got.payload);
		expect(input.startsWith(head)).toBe(true);
		expect(input.endsWith(tail)).toBe(true);
		expect(removed).toBe(input.length - head.length - tail.length);
		expect(Buffer.byteLength(got.payload as string)).toBeGreaterThanOrEqual(MIN_KEPT_BYTES);
	}

	describe("golden corpus", () => {
		test("the corpus has the 16 cases this file knows", () => {
			expect(corpus.cases).toHaveLength(16);
			expect(corpus.cases.filter((c) => c.expected === "see checks").map((c) => c.name)).toEqual(["oversized line is cut in the middle"]);
		});

		for (const c of corpus.cases) {
			test(c.name, async () => {
				const lines = await run(c.call);
				if (c.expected === null) {
					expect(lines).toEqual([]);
					return;
				}
				expect(lines).toHaveLength(1);
				const line = lines[0] as string;
				expect(line.startsWith('{"timestamp":')).toBe(true);
				expect(line.indexOf("\n")).toBe(line.length - 1);
				const got = parse(line);
				if (c.expected === "see checks") checkOversized(line, got, c.call);
				else expect(got).toEqual(c.expected);
			});
		}
	});
}
