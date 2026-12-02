// What a unit of work carries without a parameter (contract.md section 9: "In JS the two ctx
// rules hold without a parameter"): attributes for every line written inside it, and its
// logger. The carrier is one AsyncLocalStorage; it follows await, timers and parallel tasks.
import { AsyncLocalStorage } from "node:async_hooks";
import { type Attrs, type Pair, pairsOf } from "./line.ts";
import type { Logger } from "./logger.ts";

type Scope = {
	fixed: readonly Pair[];
	set: AttrSet | undefined;
	logger: Logger | undefined;
};

const EMPTY: Scope = { fixed: [], set: undefined, logger: undefined };
const storage = new AsyncLocalStorage<Scope>();

function scope(): Scope {
	return storage.getStore() ?? EMPTY;
}

/**
 * Runs body so that every line written inside it carries attrs: after the logger's own
 * attributes and before the line's, so a line's attribute with the same key wins. Calls nest:
 * an inner call keeps the outer attributes and adds its own.
 */
export function withAttrs<T>(attrs: Attrs, body: () => T): T {
	const current = scope();
	return storage.run({ ...current, fixed: [...current.fixed, ...pairsOf(attrs)] }, body);
}

/**
 * The attributes a unit of work gathers while it runs. Every line written inside the unit
 * carries what the set holds at that moment. A set opened inside another unit keeps the outer
 * set's attributes in front of its own.
 */
export class AttrSet {
	readonly #parent: AttrSet | undefined;
	readonly #pairs: Pair[] = [];

	constructor(parent: AttrSet | undefined) {
		this.#parent = parent;
	}

	add(attrs: Attrs): void {
		this.#pairs.push(...pairsOf(attrs));
	}

	/** A copy of the set's attributes, the outer sets' first. */
	attrs(): Pair[] {
		return [...(this.#parent?.attrs() ?? []), ...this.#pairs];
	}
}

/** Runs body as a unit of work with a new, empty AttrSet, which body gets. */
export function withAttrSet<T>(body: (set: AttrSet) => T): T {
	const current = scope();
	const set = new AttrSet(current.set);
	return storage.run({ ...current, set }, () => body(set));
}

/** The AttrSet of the unit of work this code runs in, or undefined outside one. */
export function currentAttrSet(): AttrSet | undefined {
	return scope().set;
}

/**
 * The attributes a line written here would get from its surroundings, oldest first: those of
 * withAttrs, then those of the unit's AttrSet. A later key wins in the line.
 */
export function currentAttrs(): Pair[] {
	const current = scope();
	return [...current.fixed, ...(current.set?.attrs() ?? [])];
}

/** Runs body with logger as the one currentLogger returns. */
export function withLogger<T>(logger: Logger, body: () => T): T {
	return storage.run({ ...scope(), logger }, body);
}

/** The logger withLogger set around this code, or undefined. */
export function currentLogger(): Logger | undefined {
	return scope().logger;
}
