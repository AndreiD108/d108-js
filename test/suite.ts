// What a cases file gets from its runner. test/bun.ts and test/vitest.ts assign each runner's own
// functions to this type with no cast, so `tsc` fails when a name here is missing from either.
// Add a matcher or a hook here only after both of those files still type-check.

type Body = () => void | Promise<void>;

/** timeoutMs replaces the runner's 5 s limit for one test. */
type Register = (name: string, body: Body, timeoutMs?: number) => void;

export type Matchers = {
	toBe(expected: unknown): void;
	toEqual(expected: unknown): void;
	toMatch(expected: RegExp | string): void;
	toContain(expected: unknown): void;
	toHaveLength(expected: number): void;
	toBeInstanceOf(expected: new (...args: never[]) => unknown): void;
	toBeUndefined(): void;
	toBeGreaterThan(expected: number | bigint): void;
	toBeGreaterThanOrEqual(expected: number | bigint): void;
	toBeLessThanOrEqual(expected: number | bigint): void;
	toThrow(expected?: RegExp | string): void;
};

export type Suite = {
	/** The runtime the entry file is written for. src/internal/harness checks that it is the one running. */
	runtime: "bun" | "node";
	describe(name: string, body: () => void): void;
	test: Register & {
		/** A skipped test names what is missing in its name: "copies match [missing: ../d108]". */
		skipIf(condition: boolean): Register;
	};
	expect(actual: unknown): Matchers & { not: Matchers };
};
