// Reads config.json into the strings the variables would hold, so one decoder serves both
// sources: 8 is "8", ["a", "b"] is "a,b", {"k": "v"} is "k:v".
import { closeSync, openSync, readSync } from "node:fs";
import { Failure } from "../failure/failure.ts";
import { DELIMITER, type Field, SEPARATOR } from "./fields.ts";

/** The largest config.json loadConfig reads, in bytes; a larger file is a usage failure. */
export const MAX_FILE_SIZE = 1 << 20;

// A number keeps its text from the file, so 12345678901234567890 reaches the decoder whole.
class Raw {
	readonly text: string;
	constructor(text: string) {
		this.text = text;
	}
}

type Json = string | boolean | Raw | null | Json[] | { [key: string]: Json };

/**
 * Returns, by variable name, every setting the file gives. A missing file gives none. A file
 * over MAX_FILE_SIZE, one that is not a JSON object, a key that is no setting, a key with a
 * dot in it, or a value of the wrong shape is a usage failure naming the file and the key.
 */
export function readFile(path: string, fields: Field[]): Map<string, string> {
	const data = readCapped(path);
	if (data === undefined) return new Map();
	if (data.length > MAX_FILE_SIZE) {
		throw new Failure("usage", `${path} is larger than 1 MiB`, "shrink the file; settings do not need that much", { details: { file: path } });
	}
	let top: Json;
	try {
		top = JSON.parse(data.toString("utf8"), (_key, value, context?: { source?: string }) =>
			typeof value === "number" ? new Raw(context?.source ?? String(value)) : value,
		);
	} catch (thrown) {
		// The parser's text can quote the file, and a secret may sit in it: keep only the position.
		const at = /position (\d+)/.exec((thrown as Error).message)?.[1];
		throw new Failure("usage", `${path} is not a JSON object: it is not valid JSON${at === undefined ? "" : ` (error at byte ${at})`}`, "fix the file", { details: { file: path } });
	}
	if (!isObject(top)) {
		throw new Failure("usage", `${path} is not a JSON object: it is ${describe(top)}`, "fix the file", { details: { file: path } });
	}
	const values = new Map<string, string>();
	const known = new Map<string, boolean>();
	for (const f of fields) {
		for (let i = 1; i < f.path.length; i++) known.set(f.path.slice(0, i).join("."), false);
		known.set(f.key, true);
		const v = lookupPath(top, f.path);
		if (v === undefined || v === null) continue;
		let text: string;
		try {
			text = toText(v, f);
		} catch (thrown) {
			const why = f.secret ? "the value has the wrong shape or an item contains the delimiter" : (thrown as Error).message;
			throw new Failure("usage", `key ${f.key} in ${path}: ${why}`, `fix key ${f.key} in ${path}`, { details: { file: path, key: f.key } });
		}
		values.set(f.name, text);
	}
	const bad = badKeys(top, [], known);
	if (bad.length > 0) {
		throw new Failure("usage", `${path}: ${bad.join("; ")}`, "fix the keys in the file", { details: { file: path } });
	}
	return values;
}

// readCapped reads at most MAX_FILE_SIZE + 1 bytes, so a huge file costs one byte over the cap;
// undefined when the file does not exist.
function readCapped(path: string): Buffer | undefined {
	let fd: number;
	try {
		fd = openSync(path, "r");
	} catch (thrown) {
		if ((thrown as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw unreadableFile(path, thrown);
	}
	try {
		const buffer = Buffer.alloc(MAX_FILE_SIZE + 1);
		let size = 0;
		for (let n = -1; n !== 0 && size < buffer.length; size += n) {
			n = readSync(fd, buffer, size, buffer.length - size, null);
		}
		return buffer.subarray(0, size);
	} catch (thrown) {
		throw unreadableFile(path, thrown);
	} finally {
		closeSync(fd);
	}
}

function unreadableFile(path: string, thrown: unknown): Failure {
	return new Failure("usage", `cannot read ${path}: ${(thrown as Error).message}`, "fix the file's permissions or remove it", {
		details: { file: path },
		cause: thrown,
	});
}

function isObject(v: Json | undefined): v is { [key: string]: Json } {
	return typeof v === "object" && v !== null && !(v instanceof Raw) && !Array.isArray(v);
}

function describe(v: Json): string {
	if (v === null) return "null";
	if (Array.isArray(v)) return "a list";
	if (v instanceof Raw) return "a number";
	return `a ${typeof v}`;
}

// lookupPath walks nested objects; a non-object on the way is "not set" (badKeys reports it).
function lookupPath(top: { [key: string]: Json }, path: string[]): Json | undefined {
	let cur: Json | undefined = top;
	for (const p of path) {
		if (!isObject(cur) || !Object.hasOwn(cur, p)) return undefined;
		cur = cur[p];
	}
	return cur;
}

// badKeys lists, sorted, the keys that name no setting, the keys with a dot in them (one
// spelling per file) and the group keys whose value is not an object. known maps a key to true
// for a setting, false for a group.
function badKeys(obj: { [key: string]: Json }, path: string[], known: Map<string, boolean>): string[] {
	const out: string[] = [];
	for (const [k, v] of Object.entries(obj)) {
		const p = [...path, k];
		const key = p.join(".");
		const leaf = known.get(key);
		if (k.includes(".")) out.push(`key ${key} must be nested: ${nestedSpelling(k)}`);
		else if (leaf === undefined) out.push(`key ${key} is no setting`);
		else if (leaf || v === null) continue;
		else if (!isObject(v)) out.push(`key ${key} must be an object`);
		else out.push(...badKeys(v, p, known));
	}
	return out.sort();
}

function nestedSpelling(dotted: string): string {
	const parts = dotted.split(".");
	return `${parts.map((p) => JSON.stringify(p)).join(": {")}: ...${"}".repeat(parts.length - 1)}`;
}

// toText renders a file value as a variable would hold it: scalars as their JSON text, lists
// joined with the delimiter, objects as key:value items for a map setting.
function toText(v: Json, f: Field): string {
	if (Array.isArray(v)) {
		return v
			.map((item) => {
				const s = scalar(item, "list item");
				if (s.includes(DELIMITER)) throw new Error(`list item ${JSON.stringify(s)} contains the delimiter ${JSON.stringify(DELIMITER)}`);
				return s;
			})
			.join(DELIMITER);
	}
	if (isObject(v)) {
		if (f.kind.type !== "map") throw new Error("expected a value, got an object");
		return Object.keys(v)
			.sort()
			.map((k) => {
				const s = scalar(v[k] as Json, `item ${k}`);
				if ([k, s].some((t) => t.includes(DELIMITER) || t.includes(SEPARATOR))) {
					throw new Error(`item ${k} contains the delimiter ${JSON.stringify(DELIMITER)} or the separator ${JSON.stringify(SEPARATOR)}`);
				}
				return `${k}${SEPARATOR}${s}`;
			})
			.join(DELIMITER);
	}
	return scalar(v, "value");
}

function scalar(v: Json, what: string): string {
	if (typeof v === "string") return v;
	if (typeof v === "boolean") return v ? "true" : "false";
	if (v instanceof Raw) return v.text;
	throw new Error(`${what} must be a string, number or boolean`);
}
