// Runs one test lane and fails when no test ran: both runners exit 0 when every test skipped.
//   bun scripts/lane.ts <lane> [bun test arguments]      the lane under Bun, config bunfig.<lane>.toml
//   node scripts/lane.ts <lane> [vitest arguments]       the lane under Node through Vitest, config vitest.<lane>.config.ts
// A skipped test names what is missing in its own name or in a describe around it:
// "copies match [missing: ../d108]".
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readReport, verdict } from "../src/internal/itest/report.ts";

function main(): number {
	const [lane, ...rest] = process.argv.slice(2);
	const onBun = process.versions.bun !== undefined;
	const usage = `usage: ${onBun ? "bun" : "node"} scripts/lane.ts <lane> [test arguments]`;
	if (lane === undefined) {
		console.error(`lane: no lane given; ${usage}`);
		return 2;
	}
	const config = onBun ? `bunfig.${lane}.toml` : `vitest.${lane}.config.ts`;
	if (!existsSync(config)) {
		console.error(`lane: no ${config} in ${process.cwd()}, so there is no lane "${lane}" for this runtime; ${usage}`);
		return 2;
	}

	const dir = mkdtempSync(join(tmpdir(), `lane-${lane}-`));
	const report = join(dir, "junit.xml");
	const command = onBun
		? ["test", `--config=${config}`, "--reporter=junit", `--reporter-outfile=${report}`, ...rest]
		: [
				"node_modules/vitest/vitest.mjs",
				"run",
				`--config=${config}`,
				"--reporter=default",
				"--reporter=junit",
				`--outputFile.junit=${report}`,
				...rest,
			];
	try {
		const run = spawnSync(process.execPath, command, { stdio: "inherit" });
		if (run.error !== undefined) {
			console.error(`lane ${lane}: cannot start the tests: ${run.error.message}`);
			return 1;
		}
		if (run.signal !== null) {
			console.error(`lane ${lane}: the tests were stopped by ${run.signal}`);
			return 1;
		}
		const result = verdict(lane, run.status ?? 1, existsSync(report) ? readReport(readFileSync(report, "utf8")) : undefined);
		for (const line of result.skipLines) console.log(line);
		if (result.error !== undefined) console.error(result.error);
		return result.code;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

process.exit(main());
