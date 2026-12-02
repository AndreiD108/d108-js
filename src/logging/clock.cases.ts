import type { Suite } from "../../test/suite.ts";
import { makeClock, parseInstant, systemClock, timestamp, utcDate } from "./clock.ts";

const MS = 1_000_000n;

export function cases({ describe, test, expect }: Suite): void {
	describe("clock", () => {
		test("a timestamp has six fraction digits and Z", () => {
			expect(timestamp(parseInstant("2026-10-27T14:03:11.482913Z"))).toBe("2026-10-27T14:03:11.482913Z");
			expect(timestamp(parseInstant("2026-10-27T14:03:11.000001Z"))).toBe("2026-10-27T14:03:11.000001Z");
			expect(timestamp(parseInstant("2026-10-27T14:03:11.5Z"))).toBe("2026-10-27T14:03:11.500000Z");
			expect(timestamp(parseInstant("2026-10-27T14:03:11Z"))).toBe("2026-10-27T14:03:11.000000Z");
			expect(timestamp(parseInstant("2026-10-27T16:03:11.482913999+02:00"))).toBe("2026-10-27T14:03:11.482913Z");
			expect(() => parseInstant("yesterday")).toThrow("not an RFC 3339 timestamp");
		});

		test("the date of a file name is the UTC date", () => {
			expect(utcDate(parseInstant("2026-10-27T23:59:59.999999Z"))).toBe("2026-10-27");
			expect(utcDate(parseInstant("2026-10-28T00:30:00+02:00"))).toBe("2026-10-27");
		});

		test("digits below the millisecond come from the monotonic clock", () => {
			let wall = 1_000;
			let monotonic = 77n;
			const clock = makeClock(
				() => wall,
				() => monotonic,
			);
			expect(clock()).toBe(1_000n * MS);
			monotonic += 250_000n;
			expect(clock()).toBe(1_000n * MS + 250_000n);
			wall = 1_001;
			monotonic += 850_000n;
			expect(clock()).toBe(1_001n * MS + 100_000n);
		});

		test("the clock follows the wall clock after a sleep or a clock change", () => {
			let wall = 1_000;
			let monotonic = 0n;
			const clock = makeClock(
				() => wall,
				() => monotonic,
			);
			// A sleeping machine: an hour on the wall clock, almost nothing on the monotonic one.
			wall += 3_600_000;
			monotonic += 1_000n;
			expect(clock()).toBe(BigInt(wall) * MS);
			monotonic += 500_000n;
			expect(clock()).toBe(BigInt(wall) * MS + 500_000n);
			// The wall clock set back.
			wall -= 10_000;
			monotonic += 1_000n;
			expect(clock()).toBe(BigInt(wall) * MS);
		});

		test("a reading that lags the wall clock's millisecond moves up to it", () => {
			let wall = 1_000;
			let monotonic = 0n;
			const clock = makeClock(
				() => wall,
				() => monotonic,
			);
			wall = 1_001;
			monotonic += 200_000n;
			expect(clock()).toBe(1_001n * MS);
			monotonic += 300_000n;
			expect(clock()).toBe(1_001n * MS + 300_000n);
		});

		test("the system clock is the wall clock", () => {
			const before = Date.now();
			const reading = Number(systemClock() / MS);
			expect(reading).toBeGreaterThanOrEqual(before);
			expect(reading).toBeLessThanOrEqual(Date.now());
		});
	});
}
