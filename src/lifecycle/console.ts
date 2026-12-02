import { format } from "node:util";
import type { Level } from "../logging/line.ts";
import type { Logger } from "../logging/logger.ts";
import { isError } from "../logging/value.ts";

const METHODS = [
	["debug", "debug"],
	["log", "info"],
	["info", "info"],
	["warn", "warn"],
	["error", "error"],
] as const satisfies readonly (readonly [keyof Console, Level])[];

type Writable = Record<(typeof METHODS)[number][0], (...args: unknown[]) => void>;

/**
 * Makes console.debug, log, info, warn and error write log lines through log, at DEBUG, INFO,
 * INFO, WARN and ERROR: the body is the arguments as console formats them, and the first Error
 * among them is the line's exception.*. Returns the function that puts the old methods back.
 */
export function routeConsole(log: Logger): () => void {
	const target = console as unknown as Writable;
	const saved = METHODS.map(([method]) => [method, target[method]] as const);
	for (const [method, level] of METHODS) {
		target[method] = (...args: unknown[]) => {
			const error = args.find(isError);
			const rest = error === undefined ? args : args.filter((arg) => arg !== error);
			log.log(level, format(...rest), error === undefined ? undefined : { error });
		};
	}
	return () => {
		for (const [method, original] of saved) target[method] = original;
	};
}
