// The doctor section "settings": each setting's value and source as loadConfig resolved it, a
// secret one as set or unset, and after a failure an "error" item with the next step.
import { addSection, type Item } from "../doctor/doctor.ts";
import type { Failure } from "../failure/failure.ts";
import { safeString } from "../logging/value.ts";
import { formatDuration } from "./duration.ts";
import type { Field } from "./fields.ts";

/** Where a setting's value came from. */
export type Source = "env" | "file" | "default";

/** A setting with the value its schema gave. */
export type Resolved = { field: Field; source: Source; value: unknown };

/** Replaces the section with a snapshot of resolved, then the failure's item when there is one. */
export function registerSettings(resolved: Resolved[], failure: Failure | undefined): void {
	const items: Item[] = resolved.map(({ field, source, value }) => ({
		key: field.key,
		value: render(value, field),
		source: source === "env" ? `env ${field.name}` : source,
	}));
	if (failure !== undefined) items.push({ key: "error", value: failure.message, note: failure.nextStep });
	addSection("settings", () => items);
}

function render(value: unknown, field: Field): string {
	if (field.secret) return isEmpty(value) ? "unset" : "set";
	if (field.duration && typeof value === "number") return formatDuration(value);
	return text(value);
}

function text(value: unknown): string {
	if (value === undefined || value === null) return "";
	if (Array.isArray(value)) return value.map(text).join(", ");
	if (Object.getPrototypeOf(value) === Object.prototype) {
		return Object.entries(value as object)
			.map(([k, v]) => `${k}=${text(v)}`)
			.sort()
			.join(", ");
	}
	return safeString(value);
}

function isEmpty(value: unknown): boolean {
	if (value === undefined || value === null || value === "" || value === 0 || value === false) return true;
	if (Array.isArray(value)) return value.length === 0;
	return Object.getPrototypeOf(value) === Object.prototype && Object.keys(value as object).length === 0;
}
