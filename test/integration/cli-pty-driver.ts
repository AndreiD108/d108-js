// Runs a child that prompts "Key: " on a pseudo-terminal under Bun (Bun.spawn with terminal) for
// cli.cases.ts, which may run under Node. argv: what to type ("enter" or "ctrlc"), then the
// child's command. "enter" types a secret and Enter, reads the echo once the result is shown and
// the child still runs, then types Ctrl+C. Prints one JSON line: the echo at the prompt and after
// the read, the exit code, and what the child wrote to the terminal.
import { spawnSync } from "node:child_process";
import { readlinkSync } from "node:fs";

const [keys, ...cmd] = process.argv.slice(2);
const DEADLINE_MS = 15_000;

let screen = "";
const child = Bun.spawn(cmd, {
	terminal: {
		cols: 80,
		rows: 24,
		data(_terminal, data) {
			screen += Buffer.from(data).toString();
		},
	},
});
const kill = setTimeout(() => child.kill("SIGKILL"), DEADLINE_MS);

function echo(tty: string): "on" | "off" {
	const settings = spawnSync("stty", ["-a", "-F", tty], { encoding: "utf8" }).stdout;
	return /(^|\s)-echo(\s|$)/.test(settings) ? "off" : "on";
}

for (let i = 0; i < 1000 && !screen.includes("Key: "); i++) await Bun.sleep(10);
const tty = readlinkSync(`/proc/${child.pid}/fd/0`);
const atPrompt = echo(tty);
let afterRead: "on" | "off" | undefined;
if (keys === "enter") {
	child.terminal?.write("hunter2\r");
	for (let i = 0; i < 1000 && !screen.includes('"secret"'); i++) await Bun.sleep(10);
	afterRead = echo(tty);
}
child.terminal?.write("\u0003");
const exitCode = await child.exited;
clearTimeout(kill);
console.log(JSON.stringify({ atPrompt, afterRead, exitCode, screen }));
child.terminal?.close();
