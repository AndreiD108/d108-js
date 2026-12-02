import { capture, parse } from "../../test/logs.ts";
import type { Suite } from "../../test/suite.ts";
import { PROGRESS_INTERVAL_MS, Progress } from "./progress.ts";

/** A clock the case moves by hand. */
function handClock(): { now: () => number; move: (ms: number) => void } {
	let at = 5000;
	return { now: () => at, move: (ms) => (at += ms) };
}

export function cases({ test, expect }: Suite): void {
	test("a line every twentieth of the total", () => {
		const { log, lines } = capture();
		const clock = handClock();
		const p = new Progress("reindex", 100, { logger: log, now: clock.now });
		for (let i = 0; i < 100; i++) p.done();
		const all = lines.map(parse);
		expect(all).toHaveLength(20);
		expect([all[0]?.event_name, all[0]?.["job.name"], all[0]?.["job.id"], all[0]?.["job.items_done"], all[0]?.["job.items_total"]]).toEqual([
			"job.progress",
			"reindex",
			p.id,
			5,
			100,
		]);
		expect(all[19]?.["job.items_done"]).toBe(100);
		expect(p.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
	});

	test("the last item is always written", () => {
		const { log, lines } = capture();
		const p = new Progress("x", 7, { logger: log, now: handClock().now });
		p.done(3);
		p.done(4);
		expect(lines.map((l) => parse(l)["job.items_done"])).toEqual([3, 7]);
	});

	test("a total under 20 writes every item", () => {
		const { log, lines } = capture();
		const p = new Progress("x", 3, { logger: log, now: handClock().now });
		p.done();
		p.done();
		p.done();
		expect(lines).toHaveLength(3);
	});

	test("an unknown total writes by time only, without job.items_total", () => {
		const { log, lines } = capture();
		const clock = handClock();
		const p = new Progress("x", 0, { logger: log, now: clock.now });
		for (let i = 0; i < 50; i++) p.done();
		expect(lines).toHaveLength(0);
		clock.move(PROGRESS_INTERVAL_MS - 1);
		p.done();
		expect(lines).toHaveLength(0);
		clock.move(1);
		p.done();
		const [line] = lines.map(parse);
		expect([lines.length, line?.["job.items_done"], line?.["job.items_total"]]).toEqual([1, 52, undefined]);
	});

	test("with a total, the interval writes between the twentieths", () => {
		const { log, lines } = capture();
		const clock = handClock();
		const p = new Progress("x", 1000, { logger: log, now: clock.now });
		p.done();
		clock.move(PROGRESS_INTERVAL_MS);
		p.done();
		p.done();
		expect(lines.map((l) => parse(l)["job.items_done"])).toEqual([2]);
	});

	test("a job id per run", () => {
		const { log } = capture();
		expect(new Progress("x", 1, { logger: log }).id).not.toBe(new Progress("x", 1, { logger: log }).id);
	});
}
