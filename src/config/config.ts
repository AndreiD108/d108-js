// Loads an app's settings (contract.md section 9.5) from <Config>/config.json, then the
// environment over it, as one zod object schema defines them. A key is a setting's file key and
// names its variable: `sync: z.object({ interval })` is "sync": {"interval": ...} in the file and
// <PREFIX>SYNC_INTERVAL in the environment. Secrets do not belong here; they come from secrets.
import { join } from "node:path";
import { z } from "zod";
import { Failure } from "../failure/failure.ts";
import { envPrefix, type Identity } from "../identity/identity.ts";
import { pathsFor } from "../paths/paths.ts";
import { DecodeError, decode, kindName } from "./decode.ts";
import { parseDuration } from "./duration.ts";
import { type Field, fieldsOf, markDuration } from "./fields.ts";
import { readFile } from "./file.ts";
import { type Resolved, registerSettings, type Source } from "./settings.ts";

export { MAX_FILE_SIZE } from "./file.ts";

const DURATION_MESSAGE = 'must be a duration such as "15m", "1h30m" or "500ms"';

/** The settings file inside the Config directory. */
export const FILE_NAME = "config.json";

export type LoadOptions = {
	/**
	 * The variable prefix without its trailing underscore ("MT"), when it is not the identity's.
	 * "" turns the prefix off, for a schema of foreign names loaded on its own. A prefix with a
	 * trailing underscore throws a TypeError.
	 */
	prefix?: string;
};

/**
 * Loads the settings schema defines and registers the doctor section "settings". Per setting:
 * the variable when it is set (empty counts, and gives "", 0, false or an empty list or map), else the file's key when it is not null, else the
 * schema's default. Keys are snake_case; a value is a string, number, boolean, string enum or
 * literal, a list or a map of those (`a,b` and `k:v,k2:v2` in a variable), or a z.object group;
 * durations use duration(). `.meta({ secret: true })` on a setting or a group keeps its values
 * out of failures and doctor. It throws a usage Failure naming the key or the variable for a
 * value that does not parse, a missing required setting, a key in the file that is no setting
 * or has a dot in it, and a file over MAX_FILE_SIZE or not a JSON object; a TypeError for a
 * schema it cannot use. The doctor section exists after a failure too, ending in an "error" item.
 */
export function loadConfig<S extends z.ZodObject>(id: Pick<Identity, "name" | "prefix">, schema: S, options: LoadOptions = {}): z.output<S> {
	const fields = fieldsOf(schema, variablePrefix(id, options.prefix));
	const path = join(pathsFor(id.name, { prefix: id.prefix }).config, FILE_NAME);
	const given: Given[] = [];
	// On a failure, doctor lists the settings before the failed one: those are parsed one by one.
	const fail = (failure: Failure, before: number): never => {
		registerSettings(given.slice(0, before).map(resolve), failure);
		throw failure;
	};
	let file: Map<string, string>;
	try {
		file = readFile(path, fields);
	} catch (thrown) {
		if (thrown instanceof Failure) fail(thrown, 0);
		throw thrown;
	}
	const input: Record<string, unknown> = {};
	for (const f of fields) {
		const env = process.env[f.name];
		const fromFile = file.get(f.name);
		const [source, text]: [Source, string | undefined] = env !== undefined ? ["env", env] : fromFile !== undefined ? ["file", fromFile] : ["default", undefined];
		let value: unknown;
		try {
			value = text === undefined ? undefined : decodeOrFail(f, source, text, path);
		} catch (thrown) {
			if (thrown instanceof Failure) fail(thrown, given.length);
			throw thrown;
		}
		given.push({ field: f, source, text, value });
		setPath(input, f.path, value);
	}
	const result = schema.safeParse(input);
	if (result.success) {
		registerSettings(
			given.map(({ field, source }) => ({ field, source, value: getPath(result.data, field.path) })),
			undefined,
		);
		return result.data;
	}
	const issue = result.error.issues[0] as z.core.$ZodIssue;
	const at = given.findIndex((g) => g.field.path.every((p, i) => issue.path[i] === p));
	const g = given[at];
	if (g === undefined) {
		const where = issue.path.join(".");
		const why = given.some((s) => s.field.secret) ? `the check ${issue.code} fails` : issue.message;
		return fail(
			new Failure("usage", `settings do not fit together${where === "" ? "" : ` at ${where}`}: ${why}`, `fix the settings in ${path} or their variables`, {
				details: { file: path },
			}),
			given.length,
		);
	}
	return fail(badValue(g.field, g.source, g.text, path, issue, given.some((s) => s.field.secret)), at);
}

type Given = { field: Field; source: Source; text: string | undefined; value: unknown };

function resolve({ field, source, value }: Given): Resolved {
	const result = field.schema.safeParse(value);
	return { field, source, value: result.success ? result.data : undefined };
}

/**
 * A setting in Go's duration form ("15m", "1h30m", "1.5s", "300ms") as a number of
 * milliseconds. Its default is in milliseconds (`.default(300_000)`) or in text
 * (`.prefault("5m")`); doctor shows the value in Go's form ("5m0s").
 */
export function duration() {
	return markDuration(
		z.string().transform((text, ctx) => {
			try {
				return parseDuration(text);
			} catch {
				ctx.addIssue({ code: "invalid_format", format: "duration", input: text, message: DURATION_MESSAGE });
				return z.NEVER;
			}
		}),
	);
}

function variablePrefix(id: Pick<Identity, "name" | "prefix">, prefix: string | undefined): string {
	if (prefix === undefined) return envPrefix(id);
	if (prefix.endsWith("_")) {
		throw new TypeError(`loadConfig: prefix ${JSON.stringify(prefix)}: give the prefix without the trailing underscore`);
	}
	return prefix === "" ? "" : `${prefix}_`;
}

function decodeOrFail(f: Field, source: Source, text: string, path: string): unknown {
	try {
		return decode(text, f.kind);
	} catch (thrown) {
		if (!(thrown instanceof DecodeError)) throw thrown;
		throw valueFailure(f, source, text, path, f.secret ? `it does not parse as ${kindName(f.kind)}` : thrown.message);
	}
}

function badValue(f: Field, source: Source, text: string | undefined, path: string, issue: z.core.$ZodIssue, secrets = false): Failure {
	if (source === "default" && !hasDefault(f)) {
		return new Failure("usage", `setting ${f.key} is required`, `set key ${f.key} in ${path} or the variable ${f.name}`, {
			details: { key: f.key, variable: f.name, file: path },
		});
	}
	const where = issue.path.length > f.path.length ? `item ${issue.path.slice(f.path.length).join(".")}: ` : "";
	// A check over the whole object may quote any setting in its message, whatever its code, so
	// with a secret setting in the schema a failure names the check only.
	const hide = f.secret || secrets;
	const own = issue.code === "invalid_format" && issue.format === "duration" && issue.message === DURATION_MESSAGE;
	return valueFailure(f, source, text, path, hide && !own ? `it fails the check ${issue.code}` : where + issue.message);
}

function valueFailure(f: Field, source: Source, text: string | undefined, path: string, cause: string): Failure {
	const quoted = f.secret || text === undefined ? "" : ` ${JSON.stringify(text)}`;
	if (source === "env") {
		const details: Record<string, unknown> = { key: f.key, variable: f.name };
		if (!f.secret) details.value = text;
		return new Failure("usage", `variable ${f.name} has a bad value${quoted}: ${cause}`, `fix the variable ${f.name}`, { details });
	}
	if (source === "file") {
		return new Failure("usage", `key ${f.key} in ${path} has a bad value${quoted}: ${cause}`, `fix key ${f.key} in ${path}`, {
			details: { key: f.key, variable: f.name, file: path },
		});
	}
	return new Failure("internal", `the default of setting ${f.key} does not parse: ${cause}`, "report this to the tool's author", {
		details: { key: f.key, variable: f.name },
	});
}

function hasDefault(f: Field): boolean {
	for (let s = f.schema as z.ZodType; ; ) {
		const d = s.def as { type: string; innerType?: z.ZodType; in?: z.ZodType };
		if (d.type === "default" || d.type === "prefault" || d.type === "optional") return true;
		const next = d.type === "pipe" ? d.in : d.innerType;
		if (next === undefined) return false;
		s = next;
	}
}

function getPath(target: unknown, path: string[]): unknown {
	let cur = target;
	for (const p of path) cur = (cur as Record<string, unknown> | undefined)?.[p];
	return cur;
}

function setPath(target: Record<string, unknown>, path: string[], value: unknown): void {
	let cur = target;
	for (const p of path.slice(0, -1)) {
		cur[p] ??= {};
		cur = cur[p] as Record<string, unknown>;
	}
	if (value !== undefined) cur[path[path.length - 1] as string] = value;
}
