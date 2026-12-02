import { capture, one, parse } from "../../test/logs.ts";
import type { Suite } from "../../test/suite.ts";
import { currentAttrSet, currentAttrs, currentLogger, withAttrSet, withAttrs, withLogger } from "./logging.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The keys a line carries after process.pid. */
function ownKeys(line: Record<string, unknown>): string[] {
	const keys = Object.keys(line);
	return keys.slice(keys.indexOf("process.pid") + 1);
}

export function cases({ describe, test, expect }: Suite): void {
	describe("unit of work", () => {
		test("a line's attribute wins over the unit's, and the unit's over the logger's", () => {
			const { log, lines } = capture();
			withAttrs({ "caller.id": "s7", x: 1 }, () => {
				withAttrs({ y: 1 }, () => {
					log.with({ x: 0, z: 0 }).info("m", { x: 2 });
					expect(currentAttrs()).toEqual([
						["caller.id", "s7"],
						["x", 1],
						["y", 1],
					]);
				});
			});
			const line = one(lines);
			expect([line["caller.id"], line.x, line.y, line.z]).toEqual(["s7", 2, 1, 0]);
			expect(ownKeys(line)).toEqual(["x", "z", "caller.id", "y"]);
		});

		test("the unit's attribute wins over the logger's when the line has none", () => {
			const { log, lines } = capture();
			withAttrs({ x: 1 }, () => log.with({ x: 0 }).info("m"));
			expect(one(lines).x).toBe(1);
		});

		test("an attribute set shows on later lines of its unit, and an inner set keeps the outer one's", () => {
			const { log, lines } = capture();
			withAttrs({ fixed: "f", k: "fixed" }, () => {
				withAttrSet((outer) => {
					outer.add({ outer: "o", k: "outer" });
					withAttrSet((inner) => {
						inner.add({ inner: "i" });
						expect(currentAttrSet()).toBe(inner);
						log.info("a", { k: "record" });
						inner.add([["late", "l"]]);
						log.info("b");
					});
					expect(currentAttrSet()).toBe(outer);
					log.info("c");
				});
			});
			const [a, b, c] = lines.map(parse) as [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>];
			expect([a.fixed, a.outer, a.inner, a.k, "late" in a]).toEqual(["f", "o", "i", "record", false]);
			expect([b.late, b.k]).toEqual(["l", "outer"]);
			expect(["inner" in c, c.outer]).toEqual([false, "o"]);
		});

		test("outside a unit there is no set, no attribute and no logger", () => {
			const { log, lines } = capture();
			withAttrs({ unit: 1 }, () => withAttrSet((set) => set.add({ gathered: true })));
			expect([currentAttrSet(), currentAttrs(), currentLogger()]).toEqual([undefined, [], undefined]);
			log.info("after");
			expect(ownKeys(one(lines))).toEqual([]);
		});

		test("the body's result is returned, and what it throws is thrown", () => {
			expect(withAttrs({ a: 1 }, () => 7)).toBe(7);
			expect(withAttrSet(() => "set")).toBe("set");
			const { log } = capture();
			expect(withLogger(log, () => true)).toBe(true);
			expect(() =>
				withAttrs({ a: 1 }, () => {
					throw new Error("from the body");
				}),
			).toThrow("from the body");
			expect(currentAttrs()).toEqual([]);
		});

		test("the logger of a unit is the one withLogger set; attributes around it do not change it", async () => {
			const { log } = capture();
			const other = log.with({ other: true });
			await withLogger(log, async () => {
				expect(currentLogger()).toBe(log);
				await sleep(1);
				expect(currentLogger()).toBe(log);
				withAttrs({ a: 1 }, () => withAttrSet(() => expect(currentLogger()).toBe(log)));
				withLogger(other, () => {
					expect(currentLogger()).toBe(other);
					expect(currentAttrs()).toEqual([]);
				});
				expect(currentLogger()).toBe(log);
			});
			expect(withAttrs({ a: 1 }, () => withLogger(log, () => currentAttrs()))).toEqual([["a", 1]]);
			expect(currentLogger()).toBeUndefined();
		});

		test("eight units that run at once keep their own attributes over await, timers and microtasks", async () => {
			const { log, lines } = capture();
			const unit = (n: number) =>
				withAttrs({ unit: n }, () =>
					withAttrSet(async (set) => {
						log.info("start");
						await sleep((n * 3) % 7);
						set.add({ step: `s${n}` });
						await Promise.resolve();
						await new Promise<void>((resolve) => setImmediate(resolve));
						log.info("middle");
						await new Promise<void>((resolve) => {
							setTimeout(() => {
								log.info("timer");
								resolve();
							}, 7 - n);
						});
						await Promise.all([1, 2].map(async (part) => {
							await sleep(part);
							log.info("part", { part });
						}));
					}),
				);
			await Promise.all([0, 1, 2, 3, 4, 5, 6, 7].map(unit));
			const got = lines.map(parse);
			expect(got).toHaveLength(8 * 5);
			for (let n = 0; n < 8; n++) {
				const mine = got.filter((line) => line.unit === n);
				expect(mine.map((line) => [line.body, line.step]).sort()).toEqual([
					["middle", `s${n}`],
					["part", `s${n}`],
					["part", `s${n}`],
					["start", undefined],
					["timer", `s${n}`],
				]);
			}
		});
	});
}
