import type { Suite } from "../../../test/suite.ts";
import { type Report, readReport, verdict } from "./report.ts";

// Both reports are of the same four tests, as each runner wrote them: one ran, three skipped.
const BUN = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="4" assertions="1" failures="0" skipped="3" time="0.005">
  <testsuite name="test/integration/probe.test.ts" file="test/integration/probe.test.ts" tests="4" assertions="1" failures="0" skipped="3" time="0.0004" hostname="host">
    <testsuite name="outer [missing: Docker]" file="test/integration/probe.test.ts" line="3" tests="2" assertions="1" failures="0" skipped="1" time="0" hostname="host">
      <testsuite name="inner" file="test/integration/probe.test.ts" line="4" tests="2" assertions="1" failures="0" skipped="1" time="0" hostname="host">
        <testcase name="skipped in two describes" classname="inner &gt; outer [missing: Docker]" time="0" file="test/integration/probe.test.ts" line="5" assertions="0">
          <skipped />
        </testcase>
        <testcase name="ran &lt;&amp;&quot;&apos;&gt; in two describes" classname="inner &gt; outer [missing: Docker]" time="0.000007" file="test/integration/probe.test.ts" line="6" assertions="1" />
      </testsuite>
    </testsuite>
    <testcase name="top skipped [missing: a &amp; b]" classname="" time="0" file="test/integration/probe.test.ts" line="9" assertions="0">
      <skipped />
    </testcase>
    <testcase name="top skipped unnamed" classname="" time="0" file="test/integration/probe.test.ts" line="10" assertions="0">
      <skipped />
    </testcase>
  </testsuite>
</testsuites>
`;

const VITEST = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="4" failures="0" errors="0" time="0.003">
    <testsuite name="test/integration/probe.vitest.ts" timestamp="2026-12-02T22:30:35.615Z" hostname="host" tests="4" failures="0" errors="0" skipped="3" time="0.0016">
        <testcase classname="test/integration/probe.vitest.ts" name="outer [missing: Docker] &gt; inner &gt; skipped in two describes" time="0">
            <skipped/>
        </testcase>
        <testcase classname="test/integration/probe.vitest.ts" name="outer [missing: Docker] &gt; inner &gt; ran &lt;&amp;&quot;&apos;&gt; in two describes" time="0.00087">
        </testcase>
        <testcase classname="test/integration/probe.vitest.ts" name="top skipped [missing: a &amp; b]" time="0">
            <skipped/>
        </testcase>
        <testcase classname="test/integration/probe.vitest.ts" name="top skipped unnamed" time="0">
            <skipped/>
        </testcase>
    </testsuite>
</testsuites>
`;

const WANT: Report = {
	ran: 1,
	skips: [
		{ name: "outer > inner > skipped in two describes", missing: "Docker" },
		{ name: "top skipped", missing: "a & b" },
		{ name: "top skipped unnamed", missing: 'not named; write the test\'s name as "<test> [missing: <what>]"' },
	],
};

const skipped = (...names: string[]): Report => ({ ran: 0, skips: names.map((name) => ({ name, missing: "logcheck on PATH" })) });

export function cases({ describe, test, expect }: Suite): void {
	describe("the lane's report", () => {
		test("a bun test report: nested suites, one test ran", () => {
			expect(readReport(BUN)).toEqual(WANT);
		});

		test("a Vitest report: describes in the test's name, one test ran", () => {
			expect(readReport(VITEST)).toEqual(WANT);
		});

		test("a report with no test", () => {
			expect(readReport('<testsuites name="bun test" tests="0"></testsuites>')).toEqual({ ran: 0, skips: [] });
		});
	});

	describe("the lane's verdict", () => {
		test("every test skipped fails and names each skip", () => {
			const result = verdict("integration", 0, skipped("T0", "T1"));
			expect(result.code).toBe(1);
			expect(result.skipLines).toEqual(["SKIP T0: logcheck on PATH", "SKIP T1: logcheck on PATH"]);
			expect(result.error).toMatch(/^lane integration: no test ran \(2 skipped\)/);
		});

		test("one test ran passes and still names the skips", () => {
			const result = verdict("integration", 0, { ran: 1, skips: skipped("T0").skips });
			expect(result.code).toBe(0);
			expect(result.skipLines).toEqual(["SKIP T0: logcheck on PATH"]);
			expect(result.error).toBeUndefined();
		});

		test("a run with no test at all fails", () => {
			expect(verdict("integration", 0, { ran: 0, skips: [] }).code).toBe(1);
		});

		test("a failed run keeps its code", () => {
			const result = verdict("integration", 2, skipped("T0"));
			expect(result.code).toBe(2);
			expect(result.error).toBeUndefined();
		});

		test("a passed run without a report fails", () => {
			const result = verdict("integration", 0, undefined);
			expect(result.code).toBe(1);
			expect(result.error).toMatch(/wrote no report/);
		});
	});
}
