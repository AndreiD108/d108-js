// Turns a zod object schema into its settings: per leaf the file key, the variable name, the
// kind of string decoding and whether its value is secret. The schema is the app's code, so
// anything the loader cannot use throws a TypeError.
import { z } from "zod";

/** How a value given as text (a variable, or a file value as the variable would hold it) becomes input for zod. */
export type Kind =
	| { type: "string" | "number" | "boolean" }
	| { type: "list"; item: Kind }
	| { type: "map"; value: Kind };

/** One setting: a leaf of the schema that is not an object. */
export type Field = {
	/** The file key path, dotted: "sync.interval". */
	key: string;
	/** key split: the object path in the file and in the input. */
	path: string[];
	/** The variable name with the prefix: "MYAPP_SYNC_INTERVAL". */
	name: string;
	schema: z.ZodType;
	kind: Kind;
	secret: boolean;
	duration: boolean;
};

export const DELIMITER = ",";
export const SEPARATOR = ":";

const KEY_PATTERN = /^[a-z][a-z0-9_]*$/;
const durations = new WeakSet<z.ZodType>();

/** Marks schema as a duration, so doctor writes its value in Go's form. */
export function markDuration<T extends z.ZodType>(schema: T): T {
	durations.add(schema);
	return schema;
}

/** Lists the settings of schema in declaration order; prefix ends with "_" or is empty. */
export function fieldsOf(schema: z.ZodType, prefix: string): Field[] {
	if (def(schema).type !== "object") {
		throw new TypeError("loadConfig: the schema must be a z.object");
	}
	const out: Field[] = [];
	walk(schema as z.ZodObject, [], false, prefix, out);
	const byName = new Map<string, string>();
	for (const f of out) {
		const other = byName.get(f.name);
		if (other !== undefined) {
			throw new TypeError(`loadConfig: settings ${other} and ${f.key} both read the variable ${f.name}`);
		}
		byName.set(f.name, f.key);
	}
	return out;
}

function walk(object: z.ZodObject, path: string[], secret: boolean, prefix: string, out: Field[]): void {
	for (const [key, schema] of Object.entries(object.shape as Record<string, z.ZodType>)) {
		const here = [...path, key];
		const where = here.join(".");
		if (!KEY_PATTERN.test(key)) {
			throw new TypeError(`loadConfig: key ${JSON.stringify(where)}: a setting key matches ^[a-z][a-z0-9_]*$`);
		}
		const layers = unwrap(schema);
		const inner = layers[layers.length - 1] as z.ZodType;
		const marked = secret || layers.some(isSecret);
		if (def(inner).type === "object") {
			if (layers.length > 1) {
				throw new TypeError(`loadConfig: group ${where} must be a plain z.object, without optional, default or a transform`);
			}
			const before = out.length;
			walk(inner as z.ZodObject, here, marked, prefix, out);
			if (out.length === before) throw new TypeError(`loadConfig: group ${where} has no settings`);
			continue;
		}
		out.push({
			key: where,
			path: here,
			name: prefix + here.join("_").toUpperCase(),
			schema,
			kind: kindOf(inner, where),
			secret: marked,
			duration: layers.some((l) => durations.has(l)),
		});
	}
}

// unwrap lists schema and the schemas it wraps down to the one whose input decides the kind.
function unwrap(schema: z.ZodType): z.ZodType[] {
	const layers = [schema];
	for (let s = schema; ; ) {
		const d = def(s);
		const next = d.type === "pipe" ? d.in : (["optional", "default", "prefault", "readonly", "catch", "nonoptional"] as const).includes(d.type as never) ? d.innerType : undefined;
		if (next === undefined) return layers;
		s = next as z.ZodType;
		layers.push(s);
	}
}

function kindOf(schema: z.ZodType, where: string, inside = ""): Kind {
	const d = def(schema);
	switch (d.type) {
		case "string":
		case "enum":
		case "literal":
			if (d.type !== "string" && !stringValues(d)) break;
			return { type: "string" };
		case "number":
		case "boolean":
			return { type: d.type };
		case "array":
			if (inside === "") return { type: "list", item: kindOf(last(d.element as z.ZodType), where, "a list item") };
			break;
		case "record":
			if (inside === "") return { type: "map", value: kindOf(last(d.valueType as z.ZodType), where, "a map value") };
			break;
	}
	const what = inside === "" ? "a setting" : inside;
	throw new TypeError(
		`loadConfig: setting ${where}: ${what} of zod type ${d.type} is not supported; use string, number, boolean, string enum or literal${inside === "" ? ", a list or a map of those, or a z.object group" : ""}`,
	);
}

function last(schema: z.ZodType): z.ZodType {
	return unwrap(schema).at(-1) as z.ZodType;
}

function stringValues(d: Def): boolean {
	const values = d.type === "enum" ? Object.values(d.entries as object) : (d.values as unknown[]);
	return values.every((v) => typeof v === "string");
}

function isSecret(schema: z.ZodType): boolean {
	return z.globalRegistry.get(schema)?.secret === true;
}

type Def = { type: string; in?: unknown; innerType?: unknown; element?: unknown; valueType?: unknown; entries?: unknown; values?: unknown };

function def(schema: z.ZodType): Def {
	return schema.def as unknown as Def;
}
