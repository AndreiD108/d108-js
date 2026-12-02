// One log line as an ordered set of keys, `timestamp` first, and the key rules of contract.md
// section 2: attributes flatten with dots, a fixed key from a call site becomes attr.<key>, a
// key over 128 bytes is dropped, a later key with the same name wins and keeps the first place.
import { CIRCULAR, encodeScalar, finite, isError, jsonText, MAX_DEPTH, type Scalar, safeString, shapeOf, unreadable, wellFormed } from "./value.ts";

/** The longest key written, in bytes; a longer key is dropped (contract.md section 2.3). */
export const MAX_KEY_BYTES = 128;

export type Level = "debug" | "info" | "warn" | "error" | "fatal";

/**
 * Attributes of a line: an object, or [key, value] pairs when order or a repeated key matters.
 * Any value is accepted (value.cases.ts states what each becomes).
 */
export type Attrs = Readonly<Record<string, unknown>> | ReadonlyArray<readonly [string, unknown]>;

export type Pair = readonly [key: string, value: unknown];

/** One key of a line as the line carries it. */
export type Flat = { key: string; value: Scalar };

const SEVERITY: Record<Level, [number, string]> = {
	debug: [5, "DEBUG"],
	info: [9, "INFO"],
	warn: [13, "WARN"],
	error: [17, "ERROR"],
	fatal: [21, "FATAL"],
};

/** severity_number and severity_text of a level. */
export function severity(level: Level): [number: number, text: string] {
	return SEVERITY[level] ?? SEVERITY.info;
}

const FIXED_KEYS = new Set([
	"timestamp",
	"severity_number",
	"severity_text",
	"event_name",
	"body",
	"service.name",
	"service.version",
	"service.instance.id",
	"process.pid",
	"trace_id",
	"span_id",
]);

/** Attributes as pairs. An Error given where attributes go is that error; anything else that is not an object is nothing. */
export function pairsOf(attrs: unknown): Pair[] {
	if (Array.isArray(attrs)) {
		return attrs.filter((pair): pair is Pair => Array.isArray(pair) && typeof pair[0] === "string");
	}
	if (isError(attrs)) return [["error", attrs]];
	if (typeof attrs !== "object" || attrs === null) return [];
	return Object.entries(attrs);
}

export class Line {
	readonly fields: [key: string, value: Scalar][] = [];
	/** The event name, "" on a plain line. */
	event = "";
	readonly #index = new Map<string, number>();

	/** Adds or replaces a key with no rule applied; a replaced key keeps its place. */
	set(key: string, value: Scalar): void {
		const at = this.#index.get(key);
		if (at !== undefined) {
			(this.fields[at] as [string, Scalar])[1] = value;
			return;
		}
		this.#index.set(key, this.fields.length);
		this.fields.push([key, value]);
	}

	get(key: string): Scalar | undefined {
		const at = this.#index.get(key);
		return at === undefined ? undefined : this.fields[at]?.[1];
	}

	/** Removes key when it is the last one added. */
	unsetLast(key: string): void {
		if (this.#index.get(key) === this.fields.length - 1) {
			this.fields.pop();
			this.#index.delete(key);
		}
	}

	/** Stores one attribute value under the key rules. */
	put(key: string, value: Scalar): void {
		if (Buffer.byteLength(key) > MAX_KEY_BYTES) return;
		const name = FIXED_KEYS.has(key) ? `attr.${key}` : key;
		this.set(wellFormed(name), typeof value === "number" ? finite(value) : value);
	}

	/** Adds attributes in order. One that throws while it is read is written as "!<message>" and the rest stay. */
	addAll(pairs: readonly Pair[]): void {
		for (const [key, value] of pairs) {
			try {
				this.#add("", key, value, new Set(), 0);
			} catch (thrown) {
				if (key !== "") this.put(key, unreadable(thrown));
			}
		}
	}

	#add(prefix: string, key: string, value: unknown, ancestors: Set<object>, depth: number): void {
		const shape = shapeOf(value);
		switch (shape.kind) {
			case "none":
				return;
			case "error":
				this.#addError(shape.error);
				return;
			case "members": {
				const object = value as object;
				// An object under the key "" adds its members with no prefix of its own.
				const sub = key === "" ? prefix : `${prefix}${key}.`;
				if (ancestors.has(object) || depth >= MAX_DEPTH) {
					if (key !== "") this.put(prefix + key, ancestors.has(object) ? CIRCULAR : safeString(value));
					return;
				}
				ancestors.add(object);
				for (const [name, member] of shape.members) this.#add(sub, name, member, ancestors, depth + 1);
				ancestors.delete(object);
				return;
			}
			case "array":
				if (key !== "") this.put(prefix + key, jsonText(shape.items, ancestors, depth));
				return;
			case "scalar":
				if (key !== "") this.put(prefix + key, shape.value);
		}
	}

	/** Writes an Error as exception.type, exception.message and exception.stacktrace. The attribute's own key is not used. */
	#addError(error: Error): void {
		const type = errorType(error);
		const message = safeString(error.message);
		this.put("exception.type", type);
		this.put("exception.message", message);
		const stack = stackTrace(error, `${type}: ${message}`);
		if (stack !== "") this.put("exception.stacktrace", stack);
	}

	/** The line as one JSON object and a newline. */
	json(): string {
		let out = "{";
		for (const [key, value] of this.fields) {
			if (out.length > 1) out += ",";
			out += `${JSON.stringify(key)}:${encodeScalar(value)}`;
		}
		return `${out}}\n`;
	}
}

/** exception.type: the error's name; for a subclass that keeps the name "Error", the class name. */
function errorType(error: Error): string {
	if (typeof error.name === "string" && error.name !== "" && error.name !== "Error") return error.name;
	const className: unknown = error.constructor?.name;
	return typeof className === "string" && className !== "" ? className : "Error";
}

/** The error's stack, then each error of its `cause` chain after "Caused by: ". "" when there is neither. */
function stackTrace(error: Error, title: string): string {
	const own = typeof error.stack === "string" ? error.stack : "";
	const parts: string[] = [];
	const seen = new Set<unknown>([error]);
	let cause: unknown = error.cause;
	while (cause !== undefined && cause !== null && !seen.has(cause) && seen.size < 8) {
		seen.add(cause);
		if (!isError(cause)) {
			parts.push(safeString(cause));
			break;
		}
		parts.push(typeof cause.stack === "string" && cause.stack !== "" ? cause.stack : `${errorType(cause)}: ${safeString(cause.message)}`);
		cause = cause.cause;
	}
	if (parts.length === 0) return wellFormed(own);
	return wellFormed([own === "" ? title : own, ...parts].join("\nCaused by: "));
}

/**
 * Applies the line rules to attributes and returns the keys in line order: objects flatten with
 * dots, an array becomes its JSON text, a fixed key becomes attr.<key>, a later key replaces an
 * earlier one, an Error becomes exception.*. A span that must carry the same attributes as its
 * event line is given these.
 */
export function flatten(attrs: Attrs): Flat[] {
	const line = new Line();
	line.addAll(pairsOf(attrs));
	return line.fields.map(([key, value]) => ({ key, value }));
}
