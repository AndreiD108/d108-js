// The integration lane's check: a run whose tests all skipped fails, so a missing dependency
// cannot pass the lane silently. scripts/lane.ts runs the tests with a JUnit report and hands
// the report here. Both `bun test` and Vitest exit 0 when every test skipped.

export type Skip = { name: string; missing: string };

export type Report = { ran: number; skips: Skip[] };

export type Verdict = {
	/** The lane's exit code. */
	code: number;
	/** One "SKIP <test>: <what is missing>" line per skipped test, for stdout. */
	skipLines: string[];
	/** Why the lane fails although the runner passed; undefined otherwise. */
	error: string | undefined;
};

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decode(text: string): string {
	return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (whole, ref: string) => {
		if (ref.startsWith("#x")) return String.fromCodePoint(Number.parseInt(ref.slice(2), 16));
		if (ref.startsWith("#")) return String.fromCodePoint(Number.parseInt(ref.slice(1), 10));
		return ENTITIES[ref] ?? whole;
	});
}

function attribute(tag: string, name: string): string | undefined {
	const found = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
	return found?.[1] === undefined ? undefined : decode(found[1]);
}

/**
 * Reads a JUnit report as `bun test` and Vitest write it. Bun nests a <testsuite> per file and
 * per describe; Vitest writes one per file and puts the describes in the test's name. A
 * <testcase> is one test. Suite totals repeat their children's, so only test cases are counted.
 * A skipped test names what is missing as "[missing: <what>]" in its name or in a describe.
 */
export function readReport(xml: string): Report {
	const suites: string[] = [];
	const skips: Skip[] = [];
	let ran = 0;
	let open: { name: string; skipped: boolean } | undefined;

	const close = (): void => {
		if (open === undefined) return;
		if (!open.skipped) {
			ran += 1;
		} else {
			const path = [...suites.slice(1), open.name].join(" > ");
			const missing = /\[missing: ([^\]]+)\]/.exec(path)?.[1];
			skips.push({
				name: path.replace(/\s*\[missing: [^\]]+\]/g, ""),
				missing: missing ?? 'not named; write the test\'s name as "<test> [missing: <what>]"',
			});
		}
		open = undefined;
	};

	for (const tag of xml.matchAll(/<(\/?)(testsuite|testcase|skipped)\b([^>]*)>/g)) {
		const [, slash, element, rest = ""] = tag;
		if (element === "testsuite") {
			if (slash === "/") suites.pop();
			else if (!rest.endsWith("/")) suites.push(attribute(rest, "name") ?? "");
		} else if (element === "testcase") {
			close();
			if (slash !== "/") {
				open = { name: attribute(rest, "name") ?? "", skipped: false };
				if (rest.endsWith("/")) close();
			}
		} else if (open !== undefined) {
			open.skipped = true;
		}
	}
	close();
	return { ran, skips };
}

/**
 * Decides the lane's result from the runner's exit code and its report (undefined when the
 * runner wrote none). A failed run keeps its code. A passed run fails with 1 when no test ran.
 */
export function verdict(lane: string, runnerCode: number, report: Report | undefined): Verdict {
	const skipLines = (report?.skips ?? []).map((skip) => `SKIP ${skip.name}: ${skip.missing}`);
	if (runnerCode !== 0) return { code: runnerCode, skipLines, error: undefined };
	if (report === undefined) {
		return { code: 1, skipLines, error: `lane ${lane}: the runner wrote no report, so nothing shows that a test ran` };
	}
	if (report.ran === 0) {
		return {
			code: 1,
			skipLines,
			error: `lane ${lane}: no test ran (${report.skips.length} skipped), so the lane checked nothing. Provide what the SKIP lines name and run it again.`,
		};
	}
	return { code: 0, skipLines, error: undefined };
}
