// This machine's id, which the secrets key is bound to: /etc/machine-id on Linux, IOPlatformUUID
// on macOS. The source labels are part of the file format.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** Where the id came from, as the envelope stores it, and the id itself. */
export type MachineId = { source: string; value: string };

export const SOURCE_LINUX = "linux-machine-id";
export const SOURCE_MACOS = "macos-ioplatformuuid";

/** Reads this machine's id; it throws when there is none. */
export type MachineReader = () => MachineId;

let reader: MachineReader = hostMachineId;

/** The current reader's id. */
export function readMachineId(): MachineId {
	return reader();
}

/** Replaces the reader, for tests; the returned function puts the previous one back. */
export function replaceMachineReader(next: MachineReader): () => void {
	const previous = reader;
	reader = next;
	return () => {
		reader = previous;
	};
}

function hostMachineId(): MachineId {
	if (process.platform === "linux") {
		return { source: SOURCE_LINUX, value: normalize(readFileSync("/etc/machine-id", "utf8")) };
	}
	if (process.platform === "darwin") {
		const out = execFileSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
		for (const line of out.split("\n")) {
			if (!line.includes('"IOPlatformUUID"')) continue;
			const at = line.indexOf("=");
			if (at < 0) continue;
			return { source: SOURCE_MACOS, value: normalize(line.slice(at + 1).trim().replace(/^"|"$/g, "")) };
		}
		throw new Error("ioreg printed no IOPlatformUUID");
	}
	throw new Error(`no machine id on ${process.platform}`);
}

/** Trims the whitespace and NUL bytes a file or a command adds around the id. */
export function normalize(raw: string): string {
	const value = raw.trim().replace(/^\0+|\0+$/g, "").trim();
	if (value === "") throw new Error("the machine id is empty");
	return value;
}
