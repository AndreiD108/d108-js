import { capture, cutParts, one } from "../../test/logs.ts";
import type { Suite } from "../../test/suite.ts";
import { cutMiddle, MAX_LINE_BYTES, MIN_KEPT_BYTES } from "./truncate.ts";

const bytes = (text: string) => Buffer.byteLength(text);

export function cases({ describe, test, expect }: Suite): void {
	describe("truncate", () => {
		test("the longest value is cut in the middle and the line fits", () => {
			const { log, lines } = capture();
			const big = "b".repeat(70_000);
			const mid = "m".repeat(1000);
			log.info("dump", { mid, big });
			expect(bytes(lines[0] as string)).toBeLessThanOrEqual(MAX_LINE_BYTES);
			const got = one(lines);
			expect(got.mid).toBe(mid);
			const { head, tail, removed } = cutParts(got.big);
			expect(big.startsWith(head)).toBe(true);
			expect(big.endsWith(tail)).toBe(true);
			expect(removed).toBe(big.length - head.length - tail.length);
			expect(Math.abs(head.length - tail.length)).toBeLessThanOrEqual(1);
			expect(got["log.truncated"]).toBe(true);
		});

		test("the body is cut like any value; on a tie the key written first is cut", () => {
			const { log, lines } = capture();
			const a = "a".repeat(40_000);
			log.info(a, { second: "b".repeat(40_000) });
			expect(bytes(lines[0] as string)).toBeLessThanOrEqual(MAX_LINE_BYTES);
			const got = one(lines);
			expect(got.second).toBe("b".repeat(40_000));
			expect(a.startsWith(cutParts(got.body).head)).toBe(true);
		});

		test("each value is cut once and keeps 256 bytes", () => {
			const { log, lines } = capture();
			const attrs: [string, string][] = [];
			for (let i = 0; i < 300; i++) attrs.push([`k${i}`, "v".repeat(300)]);
			log.info("many", attrs);
			const got = one(lines);
			const cut = Object.values(got).filter((value): value is string => typeof value === "string" && value.includes("…["));
			expect(cut.length).toBeGreaterThan(0);
			for (const value of cut) {
				const { head, tail } = cutParts(value);
				expect(head.length + tail.length).toBe(MIN_KEPT_BYTES);
				expect(value.split("…[")).toHaveLength(2);
			}
			expect(got["log.truncated"]).toBe(true);
		});

		test("a cut falls between characters: 2-byte, and 4-byte off the half by one", () => {
			for (const [text, width, char] of [
				["é".repeat(40_000), 2, "é"],
				[`a${"😀".repeat(20_000)}`, 4, "😀"],
			] as const) {
				const { log, lines } = capture();
				log.info("utf8", { s: text });
				expect(bytes(lines[0] as string)).toBeLessThanOrEqual(MAX_LINE_BYTES);
				const { head, tail, removed } = cutParts(one(lines).s);
				expect(text.startsWith(head)).toBe(true);
				expect(text.endsWith(tail)).toBe(true);
				expect(tail).toBe(char.repeat(tail.length / char.length));
				expect(removed % width).toBe(0);
				expect(removed).toBe(bytes(text) - bytes(head) - bytes(tail));
			}
		});

		test("a line that cannot fit is written as it is, with no log.truncated", () => {
			const { log, lines } = capture();
			const attrs: [string, string][] = [];
			for (let i = 0; i < 400; i++) attrs.push([`key_${"x".repeat(10)}_${i}`, "v".repeat(200)]);
			log.info("wide", attrs);
			expect(bytes(lines[0] as string)).toBeGreaterThan(MAX_LINE_BYTES);
			const got = one(lines);
			expect("log.truncated" in got).toBe(false);
			expect(Object.keys(got)).toHaveLength(400 + 8);
		});

		test("the sentinel's digits count against the limit", () => {
			for (const extra of [1, 9, 10, 99, 100, 999, 1000, 9979, 9980, 9981, 9999, 10_000, 99_979, 99_980, 99_999, 100_000]) {
				const { log, lines } = capture();
				log.info("edge", { pad: "p".repeat(MAX_LINE_BYTES + extra) });
				expect(bytes(lines[0] as string)).toBeLessThanOrEqual(MAX_LINE_BYTES);
				const { head, tail, removed } = cutParts(one(lines).pad);
				expect([extra, removed]).toEqual([extra, MAX_LINE_BYTES + extra - head.length - tail.length]);
			}
		});

		test("cutMiddle keeps 256 bytes when the excess asks for more", () => {
			const { head, tail, removed } = cutParts(cutMiddle("x".repeat(1000), 5000));
			expect([head.length, tail.length, removed]).toEqual([128, 128, 744]);
		});

		test("cutMiddle removes the excess and the sentinel's own bytes", () => {
			const text = "x".repeat(10_000);
			const cut = cutMiddle(text, 1000);
			expect(bytes(cut)).toBeLessThanOrEqual(bytes(text) - 1000);
			expect(bytes(cut)).toBeGreaterThanOrEqual(bytes(text) - 1000 - 2);
		});
	});
}
