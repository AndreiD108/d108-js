import type { Suite } from "../../test/suite.ts";
import { APP } from "../../test/updater.ts";
import { root } from "../cli/cli.ts";
import { probeOff } from "../cli/cli.cases.ts";
import { runCli } from "../clitest/clitest.ts";
import { updateCommands } from "./command.ts";
import { createUpdater, type Outcome, type Updater } from "./updater.ts";

export function cases({ describe, test, expect }: Suite): void {
	describe("updater commands", () => {
		const fake = (outcome: Outcome, calls: string[] = []): Updater => ({
			mode: "manual",
			intervalMs: 60_000,
			check: async () => {
				calls.push("check");
				return outcome;
			},
			update: async (o = {}) => {
				calls.push(`update ${o.version ?? "latest"}`);
				return outcome;
			},
			start: () => {},
			history: () => [{ time: "2026-12-03T00:00:00.000Z", from: "v1.0.0", to: "v1.1.0", mode: "manual" }],
		});
		const tree = (u: Updater) => {
			const top = root({ name: APP, version: "v1.0.0", instanceId: "01JBX7Q2M9K4T8V6W3R5N1P0ZD", pid: 1, prefix: "" });
			updateCommands(top, () => u);
			return top;
		};

		test("the updater is made only when an update command runs", async () => {
			let made = 0;
			const u = fake({ status: "current", running: "v1.0.0", release: "v1.0.0", installed: "v1.0.0" });
			const lazy = () => {
				const top = root({ name: APP, version: "v1.0.0", instanceId: "01JBX7Q2M9K4T8V6W3R5N1P0ZD", pid: 1, prefix: "" });
				updateCommands(top, () => {
					made++;
					return u;
				});
				return top;
			};
			for (const args of [["--help"], ["update", "--help"], ["updates", "history", "--help"]]) await runCli(lazy(), args);
			expect(made).toBe(0);
			expect((await runCli(lazy(), ["updates", "history"])).exitCode).toBe(0);
			expect(made).toBe(1);
		});

		test("doctor shows an updater that cannot be made, with the next step", async () => {
			const id = { name: APP, version: "v1.0.0", instanceId: "01JBX7Q2M9K4T8V6W3R5N1P0ZD", pid: 1, prefix: "" };
			const make = () => createUpdater(id, { repo: "owner/demo", defaultMode: "manual", settings: { interval: 30_000 } });
			const top = root(id, { doctorLoad: make });
			updateCommands(top, make);
			const r = await probeOff(() => runCli(top, ["doctor", "--format", "json"]));
			const load = (JSON.parse(r.stdout) as Record<string, Record<string, { value: string; note: string }>>).load?.error;
			expect([r.exitCode, load?.value.startsWith("update.interval is 30s"), load?.note]).toEqual([0, true, "set update.interval between 1m and 168h"]);
		});

		test("update --check only checks; its text names the command to run", async () => {
			const calls: string[] = [];
			const r = await runCli(tree(fake({ status: "available", running: "v1.0.0", release: "v1.1.0", installed: "v1.0.0" }, calls)), ["update", "--check"]);
			expect(r.exitCode).toBe(0);
			expect(calls).toEqual(["check"]);
			expect(r.stdout).toBe("v1.1.0 is available; v1.0.0 runs. Install it: demo update\n");
		});

		test("update with a version installs that one; json is the outcome", async () => {
			const calls: string[] = [];
			const outcome: Outcome = { status: "updated", running: "v1.1.0", release: "v1.0.0", installed: "v1.0.0" };
			const r = await runCli(tree(fake(outcome, calls)), ["update", "v1.0.0", "--format", "json"]);
			expect(r.exitCode).toBe(0);
			expect(calls).toEqual(["update v1.0.0"]);
			expect(JSON.parse(r.stdout)).toEqual(outcome);
		});

		test("update --check with a version is a usage failure", async () => {
			const calls: string[] = [];
			const r = await runCli(tree(fake({ status: "current", running: "v1.0.0", release: "v1.0.0", installed: "v1.0.0" }, calls)), ["update", "--check", "v1.0.0"]);
			expect(r.exitCode).toBe(2);
			expect(calls).toEqual([]);
			expect(JSON.parse(r.stderr).class).toBe("usage");
		});

		test("updates history lists the switches", async () => {
			const r = await runCli(tree(fake({ status: "current", running: "v1.0.0", release: "v1.0.0", installed: "v1.0.0" })), ["updates", "history"]);
			expect(r.stdout).toBe("2026-12-03T00:00:00.000Z v1.0.0 -> v1.1.0 manual\n");
		});
	});
}
