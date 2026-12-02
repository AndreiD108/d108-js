// Names the running program once: service.name, service.version, service.instance.id and the
// pid. Logging and tracing read the same Identity, so the three values never differ between
// the two (contract.md section 9).
import { newUlid } from "./ulid.ts";
import { processVersion } from "./version.ts";

const NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** The program's name, version, instance id and pid. Tests write it as an object literal; programs call createIdentity. */
export type Identity = {
	/** service.name: lowercase, [a-z0-9-], at most 63 bytes, stable across versions. */
	readonly name: string;
	/**
	 * service.version (contract.md section 9.4): the BUILD_VERSION the app's build defines; without
	 * it the revision of the checkout the program runs from ("abc1234", "abc1234-dirty"); else "dev".
	 */
	readonly version: string;
	/** service.instance.id: one ULID per process. */
	readonly instanceId: string;
	/** process.pid. */
	readonly pid: number;
	/** The environment prefix without the trailing underscore ("MYAPP"). Empty means derived from the name. Read it through envPrefix. */
	readonly prefix: string;
};

export type IdentityOptions = {
	/** The environment prefix, without the trailing underscore, when it must differ from the one derived from the name. */
	prefix?: string;
};

/**
 * Makes the Identity of this process. It throws when name is not a valid service.name, because
 * the contract would reject every line and span.
 */
export function createIdentity(name: string, options: IdentityOptions = {}): Identity {
	if (!NAME_PATTERN.test(name) || name.length > 63) {
		throw new TypeError(`createIdentity(${JSON.stringify(name)}): service.name must match ^[a-z0-9][a-z0-9-]*$ and be at most 63 bytes`);
	}
	return {
		name,
		version: processVersion(),
		instanceId: newUlid(),
		pid: process.pid,
		prefix: options.prefix ?? "",
	};
}

/**
 * Returns the prefix of the program's environment variables with its trailing underscore:
 * "MYAPP_" for the name "myapp", or the identity's prefix plus "_" when it has one.
 */
export function envPrefix(id: Pick<Identity, "name" | "prefix">): string {
	return id.prefix !== "" ? `${id.prefix}_` : envPrefixFor(id.name);
}

/**
 * Derives the environment prefix from a service name by the rule of contract.md section 5:
 * upper case, "-" as "_", plus a trailing underscore.
 */
export function envPrefixFor(name: string): string {
	return `${name.toUpperCase().replaceAll("-", "_")}_`;
}
