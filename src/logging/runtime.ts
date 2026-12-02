/** process.runtime.name and process.runtime.version of a process.start event (contract.md section 3). */
export type RuntimeInfo = { name: "bun" | "node"; version: string };

/**
 * Names the runtime this process runs on. Bun is asked first: under Bun, process.versions.node
 * is set too, to the Node version Bun stands in for.
 */
export function runtimeInfo(versions: Readonly<Record<string, string | undefined>> = process.versions): RuntimeInfo {
	if (versions.bun !== undefined) return { name: "bun", version: versions.bun };
	return { name: "node", version: versions.node ?? "" };
}
