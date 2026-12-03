import type { Suite } from "../../test/suite.ts";
import { formatDuration, parseDuration } from "./duration.ts";

export function cases({ describe, test, expect }: Suite): void {
	describe("durations", () => {
		test("Go's text parses into milliseconds", () => {
			const table: [string, number][] = [
				["0", 0],
				["5s", 5000],
				["15m", 900_000],
				["1h30m", 5_400_000],
				["1.5s", 1500],
				[".5s", 500],
				["1.s", 1000],
				["300ms", 300],
				["2us", 0.002],
				["2µs", 0.002],
				["2μs", 0.002],
				["1500ns", 0.0015],
				["-1m", -60_000],
				["+2h", 7_200_000],
				["1h2m3.5s", 3_723_500],
			];
			for (const [text, ms] of table) expect([text, parseDuration(text)]).toEqual([text, ms]);
		});

		test("anything else is a RangeError", () => {
			for (const text of ["", "5", "s", "5x", "1.2.3s", ".s", "-", "5s ", " 5s", "1e3s", "9999999999h"]) {
				let thrown: unknown;
				try {
					parseDuration(text);
				} catch (e) {
					thrown = e;
				}
				expect([text, thrown instanceof RangeError]).toEqual([text, true]);
			}
		});

		test("milliseconds print in Go's form", () => {
			const table: [number, string][] = [
				[0, "0s"],
				[0.0005, "500ns"],
				[0.0015, "1.5µs"],
				[300, "300ms"],
				[1.5, "1.5ms"],
				[1500, "1.5s"],
				[60_000, "1m0s"],
				[900_000, "15m0s"],
				[3_600_000, "1h0m0s"],
				[5_400_500, "1h30m0.5s"],
				[-90_000, "-1m30s"],
			];
			for (const [ms, text] of table) expect([ms, formatDuration(ms)]).toEqual([ms, text]);
		});
	});
}
