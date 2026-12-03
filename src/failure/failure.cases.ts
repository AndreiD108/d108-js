import type { Suite } from "../../test/suite.ts";
import {
	classOf,
	codeOf,
	envelope,
	exitCode,
	Failure,
	type FailureClass,
	HANGUP_EXIT_CODE,
	hasClass,
	httpStatus,
	registerClass,
	toFailure,
	writeEnvelope,
} from "./failure.ts";

function abortReason(): unknown {
	const controller = new AbortController();
	controller.abort();
	return controller.signal.reason;
}

async function timeoutReason(): Promise<unknown> {
	const signal = AbortSignal.timeout(1);
	await new Promise((resolve) => signal.addEventListener("abort", resolve));
	return signal.reason;
}

export function cases({ describe, test, expect }: Suite): void {
	describe("failure", () => {
		test("the shared table", () => {
			const want: Record<string, number> = {
				ok: 0,
				internal: 1,
				usage: 2,
				auth: 3,
				permission: 4,
				not_found: 5,
				conflict: 6,
				remote: 7,
				timeout: 8,
				cancelled: 130,
				terminated: 143,
			};
			for (const [cls, code] of Object.entries(want)) expect(`${cls} ${codeOf(cls)}`).toBe(`${cls} ${code}`);
			expect(codeOf("unknown")).toBe(1);
			expect(HANGUP_EXIT_CODE).toBe(129);
		});

		test("the class and exit code of anything thrown", async () => {
			const table: [thrown: unknown, cls: FailureClass, code: number][] = [
				[undefined, "ok", 0],
				[null, "ok", 0],
				[new Failure("not_found", "no such channel", "list channels"), "not_found", 5],
				[new Error("wrapped", { cause: new Failure("auth", "token rejected", "run login") }), "auth", 3],
				[abortReason(), "cancelled", 130],
				[new Error("fetch failed", { cause: abortReason() }), "cancelled", 130],
				[new Error("op", { cause: await timeoutReason() }), "timeout", 8],
				[new Error("plain"), "internal", 1],
				["a thrown string", "internal", 1],
			];
			for (const [thrown, cls, code] of table) {
				const label = String(thrown);
				expect(`${label}: ${classOf(thrown)}`).toBe(`${label}: ${cls}`);
				expect(`${label}: ${exitCode(thrown)}`).toBe(`${label}: ${code}`);
				expect(hasClass(thrown, cls)).toBe(true);
			}
			expect(hasClass(new Error("plain"), "usage")).toBe(false);
		});

		test("a Failure inside the chain wins over an abort around it", () => {
			const inner = new Failure("conflict", "the lock is held", "wait for the other run");
			const outer = Object.assign(new Error("aborted", { cause: inner }), { name: "AbortError" });
			expect(toFailure(outer)).toBe(inner);
		});

		test("a cause that points back at its error ends the walk", () => {
			const first: Error = new Error("first");
			first.cause = new Error("second", { cause: first });
			expect(classOf(first)).toBe("internal");
		});

		test("the cause is kept", () => {
			const cause = new Error("dial tcp: i/o timeout");
			const failure = new Failure("remote", "the server did not answer", "retry in a minute", { cause, details: { attempt: 3 } });
			expect(failure.cause).toBe(cause);
			expect(failure.message).toBe("the server did not answer");
			expect(failure.class).toBe("remote");
			expect(toFailure(failure).details).toEqual({ attempt: 3 });
			expect(failure).toBeInstanceOf(Error);
			expect("cause" in new Failure("usage", "bad flag", "see --help")).toBe(false);
		});

		test("an unclassed error keeps its text in details.cause", () => {
			const failure = toFailure(new Error("boom"));
			expect(failure.details).toEqual({ cause: "boom" });
			expect(failure.nextStep).not.toBe("");
			expect(toFailure("a thrown string").details).toEqual({ cause: "a thrown string" });
		});

		test("an empty next step throws", () => {
			expect(() => new Failure("usage", "bad flag", "")).toThrow(/empty nextStep/);
		});

		test("registerClass takes codes 9 to 125, each class and code once", () => {
			registerClass("quota", 9);
			expect(codeOf("quota")).toBe(9);
			expect(exitCode(new Failure("quota", "the daily quota is used up", "retry tomorrow"))).toBe(9);
			expect(() => registerClass("low", 8)).toThrow(/9 to 125/);
			expect(() => registerClass("high", 126)).toThrow(/9 to 125/);
			expect(() => registerClass("half", 9.5)).toThrow(/9 to 125/);
			expect(() => registerClass("quota", 10)).toThrow(/class already registered/);
			expect(() => registerClass("again", 9)).toThrow(/code taken by "quota"/);
			expect(() => registerClass("usage", 11)).toThrow(/class already registered/);
			registerClass("last", 125);
			expect(codeOf("last")).toBe(125);
		});

		test("the envelope is one JSON line", () => {
			const line = envelope(new Failure("usage", "unknown format", "use one of json, text", { details: { format: "xml" } }));
			expect(line.endsWith("\n")).toBe(true);
			expect(line.split("\n")).toHaveLength(2);
			expect(line).toBe('{"class":"usage","message":"unknown format","next_step":"use one of json, text","details":{"format":"xml"}}\n');
		});

		test("the envelope escapes a line break in the message", () => {
			const line = envelope(new Failure("usage", "two\nlines", "x"));
			expect(line.split("\n")).toHaveLength(2);
			expect(JSON.parse(line)).toEqual({ class: "usage", message: "two\nlines", next_step: "x" });
		});

		test("details that JSON cannot hold are left out, the rest stays", () => {
			const loop: Record<string, unknown> = {};
			loop.self = loop;
			for (const bad of [() => {}, Symbol("s"), 10n, loop, { deep: [() => {}] }]) {
				const line = envelope(new Failure("internal", "x", "y", { details: { good: 1, bad } }));
				expect(line).toBe('{"class":"internal","message":"x","next_step":"y"}\n');
			}
			expect(envelope(new Failure("internal", "x", "y", { details: {} }))).not.toContain("details");
		});

		test("an undefined detail is null, and a value with toJSON is what it returns", () => {
			const line = envelope(new Failure("internal", "x", "y", { details: { absent: undefined, at: new Date(0) } }));
			expect(line).toBe('{"class":"internal","message":"x","next_step":"y","details":{"absent":null,"at":"1970-01-01T00:00:00.000Z"}}\n');
		});

		test("an unclassed error gets the internal envelope with its text", () => {
			const line = envelope(new Error("boom"));
			expect(line).toContain('"class":"internal"');
			expect(line).toContain('"details":{"cause":"boom"}');
		});

		test("writeEnvelope writes the line in one write", () => {
			const chunks: string[] = [];
			writeEnvelope({ write: (chunk) => chunks.push(chunk) }, new Failure("auth", "token rejected", "run login"));
			expect(chunks).toEqual(['{"class":"auth","message":"token rejected","next_step":"run login"}\n']);
		});

		test("the HTTP status of each class; internal, ok and app classes are 500", () => {
			const table: [FailureClass, number][] = [
				["usage", 400],
				["auth", 401],
				["permission", 403],
				["not_found", 404],
				["conflict", 409],
				["cancelled", 499],
				["remote", 502],
				["terminated", 503],
				["timeout", 504],
				["internal", 500],
				["an_app_class", 500],
			];
			for (const [cls, status] of table) expect([cls, httpStatus(new Failure(cls, "m", "n"))]).toEqual([cls, status]);
			expect(httpStatus(undefined)).toBe(500);
			expect(httpStatus(new Error("plain"))).toBe(500);
			expect(httpStatus(new Error("wrapped", { cause: new Failure("not_found", "m", "n") }))).toBe(404);
		});
	});
}
