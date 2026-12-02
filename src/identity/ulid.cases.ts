import type { Suite } from "../../test/suite.ts";
import { newUlid } from "./ulid.ts";

export function cases({ describe, test, expect }: Suite): void {
	describe("newUlid", () => {
		test("encodes the time as the ULID specification's example does", () => {
			expect(newUlid(1469918176385, new Uint8Array(10))).toBe("01ARYZ6S410000000000000000");
		});

		test("encodes the largest time and all-ones random bytes", () => {
			expect(newUlid(2 ** 48 - 1, new Uint8Array(10).fill(0xff))).toBe("7ZZZZZZZZZZZZZZZZZZZZZZZZZ");
		});

		test("keeps the order of the random bits", () => {
			// 0x08 0x42 0x10 0x84 0x21 is 00001 repeated eight times: the digit 1, eight times.
			const random = new Uint8Array([0x08, 0x42, 0x10, 0x84, 0x21, 0xff, 0xff, 0xff, 0xff, 0xfe]);
			expect(newUlid(0, random)).toBe("000000000011111111ZZZZZZZY");
		});

		test("refuses a time or a random part of the wrong size", () => {
			expect(() => newUlid(2 ** 48)).toThrow(/2\^48 - 1/);
			expect(() => newUlid(-1)).toThrow(/2\^48 - 1/);
			expect(() => newUlid(0, new Uint8Array(9))).toThrow(/takes 10/);
		});

		test("draws new random bits on every call", () => {
			expect(newUlid(0)).not.toBe(newUlid(0));
		});
	});
}
