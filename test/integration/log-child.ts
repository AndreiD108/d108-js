// The child process of logging.cases.ts: a logger in a process of its own, on the runtime that
// runs the lane.
//
//	log-child.ts burst <dir>            300 lines of mixed sizes into the dated file under <dir>
//	log-child.ts env                    two lines, to the output the environment chooses
//	log-child.ts flood <count> <bytes>  <count> lines with a pad of <bytes>, to that output, non-blocking
import type { Identity } from "../../src/identity/identity.ts";
import { newUlid } from "../../src/identity/ulid.ts";
import { createLogger } from "../../src/logging/logging.ts";

const [mode = "", ...args] = process.argv.slice(2);
const id: Identity = { name: "golden", version: "1.0.0", instanceId: newUlid(), pid: process.pid, prefix: "" };

/** Mostly small, one in four up to 70 KB: some lines are over the pipe buffer and some over the line limit. */
function padSize(): number {
	return Math.floor(Math.random() * (Math.random() < 0.25 ? 70_000 : 1000));
}

switch (mode) {
	case "burst": {
		const log = createLogger(id, { output: "file", dir: args[0] as string, maxFileBytes: 0 });
		for (let i = 0; i < 300; i++) log.info("line", { i, pad: "p".repeat(padSize()) });
		break;
	}
	case "env": {
		const log = createLogger(id);
		log.info("from the child", { k: "v" });
		log.event("process.heartbeat");
		break;
	}
	case "flood": {
		// An app that also prints has used process.stdout, and that makes a pipe non-blocking: a
		// full one then fails a write with EAGAIN instead of waiting.
		process.stdout.write("");
		const log = createLogger(id);
		const pad = "p".repeat(Number(args[1]));
		for (let i = 0; i < Number(args[0]); i++) log.info("flood", { i, pad });
		break;
	}
	default:
		process.exitCode = 2;
}
