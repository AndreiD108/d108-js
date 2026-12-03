// The child process of cli.cases.ts: the sample tree under run, as a tool's main is written, plus
// leaves only a child process can check. Its folders come from the parent's testEnv.
import { abortSignal, execute, leaf, output, readSecret, stderr } from "../../src/cli/cli.ts";
import { createIdentity } from "../../src/identity/identity.ts";
import { run } from "../../src/lifecycle/lifecycle.ts";
import { sampleTree } from "../clitree.ts";

/** Larger than any pipe buffer, so the write meets a full pipe before process.exit; cli.cases.ts checks the same size. */
const BIG_BYTES = 4 * 1024 * 1024;

const id = createIdentity("cli-test");
const top = sampleTree(id);
leaf(top, "big", "Writes BIG_BYTES of text", { formats: ["text"] }).action(() => output().text(`${"x".repeat(BIG_BYTES - 1)}\n`));
leaf(top, "hold", "Says it waits on stderr, then waits for the run's signal").action(async () => {
	stderr().write("waiting\n");
	const signal = abortSignal();
	await new Promise((resolve) => (signal.aborted ? resolve(undefined) : signal.addEventListener("abort", resolve, { once: true })));
	throw signal.reason;
});
leaf(top, "secret-hold", "Reads a secret, writes it, then waits for the run's signal").action(async () => {
	output().json({ secret: await readSecret("Key: ") });
	const signal = abortSignal();
	await new Promise((resolve) => (signal.aborted ? resolve(undefined) : signal.addEventListener("abort", resolve, { once: true })));
	throw signal.reason;
});

run(id, (app) => execute(top, process.argv.slice(2), { signal: app.signal }), { heartbeat: false });
