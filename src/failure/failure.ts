// Classes errors and maps the classes to the shared exit-code table of contract.md section 9.2.
// A Failure carries a message, the next step the caller should take, and details for the error
// envelope a CLI writes on stderr.
import { safeString } from "../logging/value.ts";

/** The classes every tool gives the same meaning and the same exit code. */
export type SharedClass =
	| "ok"
	| "internal"
	| "usage"
	| "auth"
	| "permission"
	| "not_found"
	| "conflict"
	| "remote"
	| "timeout"
	| "cancelled"
	| "terminated";

/** A shared class, or one an app added with registerClass. Its string and its code are part of the tool's output contract. */
export type FailureClass = SharedClass | (string & {});

/**
 * The exit code after SIGHUP (128 + 1). No class has it: a hangup ends the process through the
 * stop sequence, not through an error.
 */
export const HANGUP_EXIT_CODE = 129;

const codes = new Map<string, number>([
	["ok", 0],
	["internal", 1],
	["usage", 2],
	["auth", 3],
	["permission", 4],
	["not_found", 5],
	["conflict", 6],
	["remote", 7],
	["timeout", 8],
	["cancelled", 130],
	["terminated", 143],
]);

/**
 * Adds an app class with its exit code. Codes 9 to 125 are the app's; the shared table owns 0
 * to 8, 130 and 143. It throws on a code outside that range and on a class or a code already
 * taken, because the tool's exit codes would then be ambiguous.
 */
export function registerClass(cls: string, code: number): void {
	const call = `registerClass(${JSON.stringify(cls)}, ${code})`;
	if (!Number.isInteger(code) || code < 9 || code > 125) throw new RangeError(`${call}: app codes are 9 to 125`);
	if (codes.has(cls)) throw new Error(`${call}: class already registered`);
	for (const [taken, existing] of codes) {
		if (existing === code) throw new Error(`${call}: code taken by ${JSON.stringify(taken)}`);
	}
	codes.set(cls, code);
}

/** Returns the exit code of a class; an unknown class has the code of "internal". */
export function codeOf(cls: FailureClass): number {
	return codes.get(cls) ?? 1;
}

export type FailureOptions = {
	/** Facts for the envelope's "details": what was asked, what was found. */
	details?: Record<string, unknown>;
	/** The error this one was made from; classOf and toFailure look through it. */
	cause?: unknown;
};

/** A classed error. `message` is the envelope's message; the class is not part of it. */
export class Failure extends Error {
	readonly class: FailureClass;
	/** What the caller should do next. */
	readonly nextStep: string;
	readonly details: Record<string, unknown> | undefined;

	/** It throws on an empty nextStep: every failure tells the caller what to do next. */
	constructor(cls: FailureClass, message: string, nextStep: string, options: FailureOptions = {}) {
		if (nextStep === "" && cls !== "ok") {
			throw new TypeError(`new Failure(${JSON.stringify(cls)}, ${JSON.stringify(message)}): empty nextStep`);
		}
		super(message, "cause" in options ? { cause: options.cause } : undefined);
		this.name = "Failure";
		this.class = cls;
		this.nextStep = nextStep;
		this.details = options.details;
	}
}

/**
 * Turns anything thrown into a Failure. Nothing (null, undefined) is class "ok". A Failure, or an
 * error with one in its `cause` chain, is that Failure. Then, by the names in the chain: an
 * "AbortError" (an aborted signal) is "cancelled" and a "TimeoutError" (AbortSignal.timeout) is
 * "timeout". Everything else is "internal".
 */
export function toFailure(thrown: unknown): Failure {
	if (thrown === null || thrown === undefined) return new Failure("ok", "", "");
	const chain = causeChain(thrown);
	const own = chain.find((link) => link instanceof Failure);
	if (own !== undefined) return own;
	if (chain.some((link) => nameOf(link) === "AbortError")) {
		return new Failure("cancelled", "cancelled before completion", "rerun the command if the result is still needed", { cause: thrown });
	}
	if (chain.some((link) => nameOf(link) === "TimeoutError")) {
		return new Failure("timeout", "deadline exceeded", "rerun; if it repeats, raise the timeout or check the remote service", {
			cause: thrown,
		});
	}
	return new Failure("internal", "unexpected internal error", "rerun once; if it repeats, report it with the command line and this error", {
		details: { cause: thrown instanceof Error ? thrown.message : safeString(thrown) },
		cause: thrown,
	});
}

/** Returns the class of anything thrown, by the rules of toFailure. */
export function classOf(thrown: unknown): FailureClass {
	return toFailure(thrown).class;
}

/** Reports whether what was thrown has the class. */
export function hasClass(thrown: unknown, cls: FailureClass): boolean {
	return classOf(thrown) === cls;
}

/** Returns the exit code for anything thrown; 0 for nothing. */
export function exitCode(thrown: unknown): number {
	return codeOf(classOf(thrown));
}

const statuses = new Map<string, number>([
	["usage", 400],
	["auth", 401],
	["permission", 403],
	["not_found", 404],
	["conflict", 409],
	["cancelled", 499],
	["remote", 502],
	["terminated", 503],
	["timeout", 504],
]);

/**
 * Returns the HTTP status a server answers with for anything thrown, by its class: usage 400,
 * auth 401, permission 403, not_found 404, conflict 409, cancelled 499, remote 502, terminated
 * 503, timeout 504. Internal, ok (a thrown null or undefined) and app classes are 500.
 */
export function httpStatus(thrown: unknown): number {
	return statuses.get(classOf(thrown)) ?? 500;
}

/**
 * Returns the one-line JSON error envelope of contract.md section 9.2, with its newline:
 * {"class","message","next_step","details"}. When one detail is a value JSON cannot hold (a
 * function, a symbol, a BigInt, a cycle), the envelope goes out without details; class, message
 * and next step are always there. An undefined detail is written as null.
 */
export function envelope(thrown: unknown): string {
	const failure = toFailure(thrown);
	const fixed = { class: failure.class, message: failure.message, next_step: failure.nextStep };
	if (failure.details !== undefined && Object.keys(failure.details).length > 0) {
		try {
			return `${JSON.stringify({ ...fixed, details: failure.details }, strict)}\n`;
		} catch {
			// The envelope goes out without details.
		}
	}
	return `${JSON.stringify(fixed)}\n`;
}

/** Writes the envelope of what was thrown to the stream, as one write. */
export function writeEnvelope(stream: { write(chunk: string): unknown }, thrown: unknown): void {
	stream.write(envelope(thrown));
}

// JSON.stringify drops a function or a symbol without a word, and an undefined property with it.
function strict(_key: string, value: unknown): unknown {
	if (typeof value === "function" || typeof value === "symbol") throw new TypeError("not a JSON value");
	return value === undefined ? null : value;
}

function causeChain(thrown: unknown): unknown[] {
	const chain: unknown[] = [];
	let link = thrown;
	while (link !== null && link !== undefined && !chain.includes(link)) {
		chain.push(link);
		link = typeof link === "object" && "cause" in link ? link.cause : undefined;
	}
	return chain;
}

function nameOf(link: unknown): unknown {
	return typeof link === "object" && link !== null && "name" in link ? link.name : undefined;
}
