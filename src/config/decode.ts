// Decodes a setting's text, from a variable or from the file, into the input its zod schema
// parses: one decoder for both sources, so "8080" and 8080 give the same setting.
import { DELIMITER, type Kind, SEPARATOR } from "./fields.ts";

const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const TRUE = new Set(["1", "t", "T", "TRUE", "true", "True"]);
const FALSE = new Set(["0", "f", "F", "FALSE", "false", "False"]);

/** Thrown for text the kind cannot read; a map item's message quotes the item. */
export class DecodeError extends Error {}

/** Decodes text by kind; empty text is the kind's zero, as in Go. List items and map keys and values are trimmed. */
export function decode(text: string, kind: Kind): unknown {
	switch (kind.type) {
		case "string":
			return text;
		case "number":
			if (text === "") return 0;
			if (!NUMBER.test(text)) throw new DecodeError("it is not a number");
			return Number(text);
		case "boolean":
			if (text === "") return false;
			if (TRUE.has(text)) return true;
			if (FALSE.has(text)) return false;
			throw new DecodeError("it is not a boolean (true or false)");
		case "list":
			return text === ""
				? []
				: text.split(DELIMITER).map((item) => {
						try {
							return decode(item.trim(), kind.item);
						} catch (thrown) {
							throw new DecodeError(`list item ${JSON.stringify(item.trim())}: ${(thrown as Error).message}`);
						}
					});
		case "map": {
			const out: Record<string, unknown> = {};
			if (text === "") return out;
			for (const item of text.split(DELIMITER)) {
				const at = item.indexOf(SEPARATOR);
				if (at < 0) throw new DecodeError(`map item ${JSON.stringify(item)} has no ${JSON.stringify(SEPARATOR)}`);
				try {
					out[item.slice(0, at).trim()] = decode(item.slice(at + 1).trim(), kind.value);
				} catch (thrown) {
					throw new DecodeError(`map item ${JSON.stringify(item)}: ${(thrown as Error).message}`);
				}
			}
			return out;
		}
	}
}

/** The kind's name in a failure that may not quote the value: "number", "list of number". */
export function kindName(kind: Kind): string {
	if (kind.type === "list") return `list of ${kindName(kind.item)}`;
	if (kind.type === "map") return `map of ${kindName(kind.value)}`;
	return kind.type;
}
