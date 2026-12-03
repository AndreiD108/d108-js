import { Command } from "@commander-js/extra-typings";
import { leaf, output, root } from "../cli/cli.ts";
import { probeOff } from "../cli/cli.cases.ts";
import { codeOf } from "../failure/failure.ts";
import type { Suite } from "../../test/suite.ts";
import { rejection } from "../../test/helpers.ts";
import { SAMPLE_ID, sampleTree } from "../../test/clitree.ts";
import { runCli } from "./clitest.ts";

const SET = "D108_CLITEST_SET";
const UNSET = "D108_CLITEST_UNSET";

function envTree() {
	const top = root(SAMPLE_ID);
	leaf(top, "env", "Reports two variables").action(() => output().json({ set: process.env[SET] ?? null, unset: process.env[UNSET] ?? null }));
	return top;
}

export function cases({ describe, test, expect }: Suite): void {
	describe("runCli", () => {
		test("sets env for the run and puts every variable back after it", async () => {
			process.env[UNSET] = "before";
			delete process.env[SET];
			try {
				const r = await runCli(envTree(), ["env"], { env: { [SET]: "during", [UNSET]: undefined } });
				expect(r.stdout).toBe('{"set":"during","unset":null}\n');
				expect([process.env[SET], process.env[UNSET]]).toEqual([undefined, "before"]);
			} finally {
				delete process.env[UNSET];
			}
		});

		test("puts env back when the run fails", async () => {
			const r = await probeOff(() => runCli(sampleTree(), ["fail", "remote"], { env: { [SET]: "during" } }));
			expect([r.exitCode, process.env[SET]]).toEqual([codeOf("remote"), undefined]);
		});

		test("raw holds the lines as written, each decoded in lines", async () => {
			const r = await probeOff(() => runCli(sampleTree(), ["plain"]));
			expect(r.raw.length).toBe(r.lines.length);
			expect(r.raw.length).toBeGreaterThan(0);
			for (const [i, line] of r.raw.entries()) {
				expect(line.endsWith("\n")).toBe(true);
				expect(JSON.parse(line)).toEqual(r.lines[i]);
			}
		});

		test("an error that is not a Failure is thrown, not turned into an exit code", async () => {
			expect(await rejection(runCli(new Command("x"), []))).toBeInstanceOf(TypeError);
			const tree = envTree();
			await runCli(tree, ["env"]);
			expect(await rejection(runCli(tree, ["env"]))).toBeInstanceOf(TypeError);
		});
	});
}
