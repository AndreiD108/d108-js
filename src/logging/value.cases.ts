// States what each kind of JavaScript value becomes in a line, and the key rules.
import { Failure } from "../failure/failure.ts";
import { capture, one, type Parsed } from "../../test/logs.ts";
import type { Suite } from "../../test/suite.ts";
import { type Attrs, flatten } from "./logging.ts";

class Point {
	x = 1;
	y = ["a"];
	#hidden = 2;
	get computed(): number {
		return this.x + this.#hidden;
	}
}

class SyncError extends Error {}

function named(): void {}

/** The line of one info call with attrs, and its raw text. */
function written(attrs: Attrs): { line: Parsed; raw: string } {
	const { log, lines } = capture();
	log.info("v", attrs);
	return { line: one(lines), raw: lines[0] as string };
}

export function cases({ describe, test, expect }: Suite): void {
	describe("values", () => {
		test("strings, numbers and booleans stay; null and undefined are left out", () => {
			const { line } = written({ s: "text", n: 3, f: 2.5, yes: true, no: false, nothing: null, missing: undefined, after: "kept" });
			expect(line).toEqual({ ...FIXED, s: "text", n: 3, f: 2.5, yes: true, no: false, after: "kept" });
		});

		test("numbers JSON cannot carry become strings; negative zero is 0", () => {
			const { line, raw } = written({ nan: Number.NaN, up: Number.POSITIVE_INFINITY, down: Number.NEGATIVE_INFINITY, zero: -0, big: 1e21, small: 1e-7 });
			expect(line).toEqual({ ...FIXED, nan: "NaN", up: "+Inf", down: "-Inf", zero: 0, big: 1e21, small: 1e-7 });
			expect(raw).toContain('"zero":0,"big":1e+21,"small":1e-7}');
		});

		test("a bigint is an integer inside the 64-bit ranges and a string outside", () => {
			const { raw } = written({ a: 7n, max: 2n ** 64n - 1n, over: 2n ** 64n, min: -(2n ** 63n), under: -(2n ** 63n) - 1n });
			expect(raw).toContain('"a":7,"max":18446744073709551615,"over":"18446744073709551616","min":-9223372036854775808,"under":"-9223372036854775809"}');
		});

		test("a symbol and a function are named, not dropped", () => {
			const anonymous = (() => () => 0)();
			const { line } = written({ sym: Symbol("s"), fn: named, anon: anonymous });
			expect(line).toEqual({ ...FIXED, sym: "Symbol(s)", fn: "[Function: named]", anon: "[Function]" });
		});

		test("a Date is its ISO instant in UTC; a RegExp its source; a boxed value its value", () => {
			const { line } = written({
				when: new Date("2026-01-02T03:04:05+01:00"),
				bad: new Date(Number.NaN),
				re: /a+/g,
				boxed: new String("s"),
				count: new Number(5),
			});
			expect(line).toEqual({ ...FIXED, when: "2026-01-02T02:04:05.000Z", bad: "Invalid Date", re: "/a+/g", boxed: "s", count: 5 });
		});

		test("objects flatten with dots; an empty one is left out", () => {
			const { line } = written({ batch: { size: 64, ok: true, inner: { deep: "d", none: null } }, empty: {}, alsoEmpty: { e: {} } });
			expect(line).toEqual({ ...FIXED, "batch.size": 64, "batch.ok": true, "batch.inner.deep": "d" });
		});

		test("a class instance gives its own enumerable fields; a Map its entries", () => {
			const { line } = written({
				pt: new Point(),
				m: new Map<unknown, unknown>([
					["b", 2],
					["a", null],
					[7, "seven"],
				]),
			});
			expect(line).toEqual({ ...FIXED, "pt.x": 1, "pt.y": '["a"]', "m.b": 2, "m.7": "seven" });
		});

		test("toJSON decides what an object is", () => {
			const { line } = written({ url: new URL("https://example.com/a?b=1"), custom: { toJSON: () => ({ a: 1 }) }, loop: new SelfJson() });
			expect(line).toEqual({ ...FIXED, url: "https://example.com/a?b=1", "custom.a": 1, loop: "[object Object]" });
		});

		test("an array, a Set and a typed array become JSON text", () => {
			const { line } = written({
				tags: ["a", "b"],
				none: [],
				mixed: [1, "a", null, undefined, { b: [2], e: {} }, new Date(0), Number.NaN, 5n, new Error("boom"), named],
				set: new Set(["a", 1]),
				floats: new Float64Array([1, Number.POSITIVE_INFINITY]),
				bigs: new BigInt64Array([1n, -2n]),
			});
			expect(line).toEqual({
				...FIXED,
				tags: '["a","b"]',
				none: "[]",
				mixed: '[1,"a",null,null,{"b":[2],"e":{}},"1970-01-01T00:00:00.000Z","NaN",5,"boom","[Function: named]"]',
				set: '["a",1]',
				floats: '[1,"+Inf"]',
				bigs: "[1,-2]",
			});
		});

		test("a hole in an array is null, so the text stays JSON", () => {
			const sparse: unknown[] = [1];
			sparse[2] = 3;
			sparse[4] = [new Array(2)];
			const { line } = written({ sparse, holes: new Array(2) });
			expect(line).toEqual({ ...FIXED, sparse: "[1,null,3,null,[[null,null]]]", holes: "[null,null]" });
			expect(JSON.parse(line.sparse as string)).toEqual([1, null, 3, null, [[null, null]]]);
		});

		test("bytes are read as UTF-8 text", () => {
			const { line } = written({
				bytes: new TextEncoder().encode("raw é"),
				buffer: Buffer.from("buf"),
				invalid: new Uint8Array([0x61, 0xff, 0x62]),
				whole: new TextEncoder().encode("ab").buffer,
			});
			expect(line).toEqual({ ...FIXED, bytes: "raw é", buffer: "buf", invalid: "a�b", whole: "ab" });
		});

		test("a lone surrogate becomes U+FFFD, in a value and in the body", () => {
			const { log, lines } = capture();
			log.info("b\ud800", { s: "a\udc00b" });
			expect(one(lines)).toEqual({ ...FIXED, body: "b�", s: "a�b" });
			expect(Buffer.from(lines[0] as string).toString()).toBe(lines[0]);
		});

		test("a value that contains itself ends where it repeats", () => {
			const node: Record<string, unknown> = { v: 1 };
			node.self = node;
			const list: unknown[] = [1];
			list.push(list, node);
			const { line } = written({ n: node, list, after: "kept" });
			expect(line).toEqual({ ...FIXED, "n.v": 1, "n.self": "[Circular]", list: '[1,"[Circular]",{"v":1,"self":"[Circular]"}]', after: "kept" });
		});

		test("an object nested past the depth limit ends as a string", () => {
			let deep: Record<string, unknown> = { leaf: 1 };
			for (let i = 0; i < 40; i++) deep = { a: deep };
			const { line } = written({ k: deep, after: "kept" });
			expect(line).toEqual({ ...FIXED, [`k${".a".repeat(32)}`]: "[object Object]", after: "kept" });
		});

		test("a value that throws while it is read is named and its siblings stay", () => {
			const { line } = written({
				before: 1,
				bad: {
					get field(): never {
						throw new Error("nope");
					},
				},
				list: [{ toJSON: () => failing() }],
				after: 2,
			});
			expect(line).toEqual({ ...FIXED, before: 1, bad: "!nope", list: '["!no json"]', after: 2 });
		});
	});

	describe("keys", () => {
		test("a fixed key from a call site becomes attr.<key>", () => {
			const { line } = written({ timestamp: "2020-01-01", "service.name": "other", event_name: "not.an.event", body: "b", trace_id: "t" });
			expect(line).toEqual({
				...FIXED,
				"attr.timestamp": "2020-01-01",
				"attr.service.name": "other",
				"attr.event_name": "not.an.event",
				"attr.body": "b",
				"attr.trace_id": "t",
			});
		});

		test("a key over 128 bytes is dropped, also when the prefix makes it so", () => {
			const { line } = written({ ["k".repeat(128)]: "kept", ["k".repeat(129)]: "dropped", ["é".repeat(65)]: "dropped", g: { ["k".repeat(127)]: "dropped" } });
			expect(line).toEqual({ ...FIXED, ["k".repeat(128)]: "kept" });
		});

		test("a later key wins and keeps the first place", () => {
			const { raw } = written([
				["n", 1],
				["m", "x"],
				["n", 2],
				["g.a", 1],
				["g", { a: 2 }],
			]);
			expect(raw).toContain('"process.pid":4242,"n":2,"m":"x","g.a":2}');
		});

		test("under the key \"\" a value is dropped and an object's members are added with no prefix", () => {
			const { line } = written({ "": "dropped", g: { "": { s: "v" }, k: 2 } });
			expect(line).toEqual({ ...FIXED, "g.s": "v", "g.k": 2 });
		});

		test("pairs that are not [string, value] and attributes that are not an object are nothing", () => {
			const { log, lines } = capture();
			log.info("a", [["k", 1], "junk", [2, "x"]] as unknown as Attrs);
			log.info("b", 5 as unknown as Attrs);
			expect(lines.map((line) => JSON.parse(line))).toEqual([
				{ ...FIXED, body: "a", k: 1 },
				{ ...FIXED, body: "b" },
			]);
		});

		test("flatten gives the keys a line would carry, in line order", () => {
			expect(flatten({ a: { b: 1 }, list: [1], when: new Date(0), body: "x", skip: null })).toEqual([
				{ key: "a.b", value: 1 },
				{ key: "list", value: "[1]" },
				{ key: "when", value: "1970-01-01T00:00:00.000Z" },
				{ key: "attr.body", value: "x" },
			]);
		});
	});

	describe("errors", () => {
		test("an Error becomes exception.* and its own key is not written", () => {
			const { line } = written({ err: new Error("boom"), after: "kept" });
			expect(line["exception.type"]).toBe("Error");
			expect(line["exception.message"]).toBe("boom");
			expect(line["exception.stacktrace"]).toMatch(/^Error: boom\n\s+at /);
			expect(line.err).toBeUndefined();
			expect(line.after).toBe("kept");
		});

		test("exception.type is the name, or the class of a subclass that keeps the name Error", () => {
			const aborted = new Error("stop");
			aborted.name = "AbortError";
			const type = (error: unknown) => written({ error }).line["exception.type"];
			expect(type(new SyncError("x"))).toBe("SyncError");
			expect(type(new TypeError("x"))).toBe("TypeError");
			expect(type(aborted)).toBe("AbortError");
			expect(type(new Failure("remote", "x", "retry"))).toBe("Failure");
		});

		test("an error without a stack has no exception.stacktrace", () => {
			const error = new Error("bare");
			error.stack = undefined;
			const { line } = written({ error });
			expect(line).toEqual({ ...FIXED, "exception.type": "Error", "exception.message": "bare" });
		});

		test("the cause chain follows the stack", () => {
			const root = new TypeError("dial timeout");
			root.stack = "TypeError: dial timeout\n    at dial (net.ts:1)";
			const middle = new Error("fetch failed", { cause: root });
			middle.stack = undefined;
			const top = new Error("sync failed", { cause: middle });
			top.stack = "Error: sync failed\n    at sync (sync.ts:9)";
			const { line } = written({ error: top });
			expect(line["exception.message"]).toBe("sync failed");
			expect(line["exception.stacktrace"]).toBe(
				"Error: sync failed\n    at sync (sync.ts:9)\nCaused by: Error: fetch failed\nCaused by: TypeError: dial timeout\n    at dial (net.ts:1)",
			);

			const plain = new Error("wrapped", { cause: "a string" });
			plain.stack = undefined;
			expect(written({ error: plain }).line["exception.stacktrace"]).toBe("Error: wrapped\nCaused by: a string");

			const loop = new Error("loop");
			loop.stack = "Error: loop";
			loop.cause = loop;
			expect(written({ error: loop }).line["exception.stacktrace"]).toBe("Error: loop");
		});

		test("an Error inside an object is the line's exception; inside an array it is its message", () => {
			const { line } = written({ job: { id: 7, error: new SyncError("inner") }, list: [new Error("in list")] });
			expect(line["job.id"]).toBe(7);
			expect(line["exception.type"]).toBe("SyncError");
			expect(line["job.error"]).toBeUndefined();
			expect(line.list).toBe('["in list"]');
		});

		test("an Error given where the attributes go is the line's exception", () => {
			const { log, lines } = capture();
			log.error("failed", new SyncError("direct") as unknown as Attrs);
			expect(one(lines)["exception.message"]).toBe("direct");
		});
	});
}

const FIXED: Parsed = {
	timestamp: "2026-10-27T14:03:11.482913Z",
	severity_number: 9,
	severity_text: "INFO",
	body: "v",
	"service.name": "golden",
	"service.version": "1.0.0",
	"service.instance.id": "01JBX7Q2M9K4T8V6W3R5N1P0ZD",
	"process.pid": 4242,
};

class SelfJson {
	toJSON(): this {
		return this;
	}
}

function failing(): never {
	throw new Error("no json");
}
