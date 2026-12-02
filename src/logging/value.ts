// Turns any JavaScript value into what a log line can carry (contract.md section 2.2): a scalar,
// the members of an object to flatten with dots, the items of an array to write as JSON text, an
// Error to write as exception.*, or nothing. value.cases.ts states each rule.
import { types } from "node:util";

/** What a key of the line holds. A bigint is written as an integer. */
export type Scalar = string | number | boolean | bigint;

export type Shape =
	| { kind: "none" }
	| { kind: "scalar"; value: Scalar }
	| { kind: "error"; error: Error }
	| { kind: "members"; members: [string, unknown][] }
	| { kind: "array"; items: unknown[] };

/** How deep nested objects and arrays are walked; deeper values are written as their String(). */
export const MAX_DEPTH = 32;

/** What a value that contains itself is written as, at the place where it repeats. */
export const CIRCULAR = "[Circular]";

const INT64_MIN = -(2n ** 63n);
const UINT64_MAX = 2n ** 64n - 1n;
const NONE: Shape = { kind: "none" };
const decoder = new TextDecoder();

/** Names a number JSON cannot carry: "NaN", "+Inf", "-Inf". Negative zero is written as 0. */
export function finite(value: number): number | string {
	if (Number.isNaN(value)) return "NaN";
	if (value === Number.POSITIVE_INFINITY) return "+Inf";
	if (value === Number.NEGATIVE_INFINITY) return "-Inf";
	return value === 0 ? 0 : value;
}

/** A string whose lone surrogates are U+FFFD, so its UTF-8 length is the length written. */
export function wellFormed(text: string): string {
	return text.isWellFormed() ? text : text.toWellFormed();
}

export function isError(value: unknown): value is Error {
	return value instanceof Error || Object.prototype.toString.call(value) === "[object Error]";
}

/** String(value) that cannot throw. */
export function safeString(value: unknown): string {
	try {
		return wellFormed(String(value));
	} catch {
		return Object.prototype.toString.call(value);
	}
}

export function shapeOf(value: unknown, hops = 0): Shape {
	if (value === undefined || value === null) return NONE;
	switch (typeof value) {
		case "string":
			return scalar(wellFormed(value));
		case "number":
			return scalar(finite(value));
		case "boolean":
			return scalar(value);
		case "bigint":
			return scalar(value >= INT64_MIN && value <= UINT64_MAX ? value : value.toString());
		case "symbol":
			return scalar(safeString(value));
		case "function":
			return scalar(value.name === "" ? "[Function]" : `[Function: ${wellFormed(value.name)}]`);
	}
	if (isError(value)) return { kind: "error", error: value };
	if (types.isDate(value)) return scalar(Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString());
	if (types.isRegExp(value)) return scalar(safeString(value));
	if (types.isBoxedPrimitive(value)) return shapeOf(value.valueOf());
	if (value instanceof Uint8Array || types.isArrayBuffer(value)) return scalar(decoder.decode(value));
	if (types.isTypedArray(value)) return { kind: "array", items: Array.from(value as ArrayLike<unknown>) };
	if (Array.isArray(value)) return { kind: "array", items: value };
	if (types.isSet(value)) return { kind: "array", items: [...value] };
	if (types.isMap(value)) return { kind: "members", members: Array.from(value, ([key, item]) => [typeof key === "string" ? key : safeString(key), item]) };
	const toJSON: unknown = (value as { toJSON?: unknown }).toJSON;
	if (typeof toJSON === "function") {
		// A toJSON that returns its own object again would never end.
		return hops >= 8 ? scalar(safeString(value)) : shapeOf(toJSON.call(value), hops + 1);
	}
	return { kind: "members", members: Object.entries(value) };
}

function scalar(value: Scalar): Shape {
	return { kind: "scalar", value };
}

/** Writes one scalar as JSON. */
export function encodeScalar(value: Scalar): string {
	switch (typeof value) {
		case "string":
			return JSON.stringify(value);
		case "number":
			return String(value);
		case "boolean":
			return value ? "true" : "false";
		case "bigint":
			return value.toString();
	}
}

/**
 * Writes the items of an array as JSON text. Inside it nothing flattens: an object stays an
 * object, null, undefined and a hole are null, an Error is its message. ancestors holds the objects
 * being walked, so a value that contains itself ends as CIRCULAR.
 */
export function jsonText(items: unknown[], ancestors: Set<object>, depth: number): string {
	if (ancestors.has(items)) return JSON.stringify(CIRCULAR);
	if (depth >= MAX_DEPTH) return JSON.stringify(safeString(items));
	ancestors.add(items);
	// Array.from, not map: map skips the holes of a sparse array, and "[1,,3]" is not JSON.
	const parts = Array.from(items, (item) => encode(item, ancestors, depth + 1));
	ancestors.delete(items);
	return `[${parts.join(",")}]`;
}

function encode(value: unknown, ancestors: Set<object>, depth: number): string {
	let shape: Shape;
	try {
		shape = shapeOf(value);
	} catch (thrown) {
		return JSON.stringify(unreadable(thrown));
	}
	switch (shape.kind) {
		case "none":
			return "null";
		case "scalar":
			return encodeScalar(shape.value);
		case "error":
			return JSON.stringify(safeString(shape.error.message));
		case "array":
			return jsonText(shape.items, ancestors, depth);
		case "members": {
			const object = value as object;
			if (ancestors.has(object)) return JSON.stringify(CIRCULAR);
			if (depth >= MAX_DEPTH) return JSON.stringify(safeString(value));
			ancestors.add(object);
			const parts = shape.members.map(([key, item]) => `${JSON.stringify(wellFormed(key))}:${encode(item, ancestors, depth + 1)}`);
			ancestors.delete(object);
			return `{${parts.join(",")}}`;
		}
	}
}

/** What is written for a value that threw while it was read (a getter, a toJSON, a proxy). */
export function unreadable(thrown: unknown): string {
	return `!${isError(thrown) ? safeString(thrown.message) : safeString(thrown)}`;
}
