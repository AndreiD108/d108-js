// Reads a key or a password: without echo on a terminal, the first line of stdin otherwise.
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { ReadStream } from "node:tty";
import { Failure } from "../failure/failure.ts";
import { abortSignal, stderr, stdin } from "./context.ts";
import type { Writer } from "./output.ts";

/** How long a Ctrl+C at the prompt waits for the run's signal to abort before it ends the read itself. */
const INTERRUPT_WAIT_MS = 1000;

/**
 * Reads one line from the run's stdin without echo, for a key or a password; the newline is not
 * part of the result. On a terminal it writes prompt to stderr, reads with echo off and puts the
 * terminal back, then writes the newline Enter did not print; Ctrl+C there is a SIGINT to this
 * process. Otherwise it reads the first line of stdin without a prompt and leaves the rest of
 * the stream unread. An aborted run signal ends the read with the signal's reason; with no input
 * at all it throws a usage Failure.
 */
export function readSecret(prompt: string): Promise<string> {
	const input = stdin();
	const signal = abortSignal();
	if (signal.aborted) return Promise.reject(signal.reason);
	if (isTerminal(input)) return readOnTerminal(input, prompt, stderr(), signal);
	return firstLine(input, signal);
}

function isTerminal(input: Readable): input is ReadStream {
	return (input as Partial<ReadStream>).isTTY === true && typeof (input as Partial<ReadStream>).setRawMode === "function";
}

function noSecret(): Failure {
	return new Failure("usage", "no secret was given", "type the secret at the prompt, or pipe one line on stdin");
}

// Raw mode turns echo off, and line editing and signals with it: Enter, Backspace, Ctrl+U,
// Ctrl+D and Ctrl+C are handled here.
function readOnTerminal(input: ReadStream, prompt: string, err: Writer, signal: AbortSignal): Promise<string> {
	return new Promise((resolve, reject) => {
		const decoder = new StringDecoder("utf8");
		let line = "";
		let restored = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		// Listeners go first and the newline cannot throw, so a failing writer leaves no raw terminal behind.
		const restore = () => {
			if (restored) return;
			restored = true;
			input.off("data", onData);
			input.off("end", onEnd);
			input.off("error", onError);
			try {
				input.setRawMode(false);
				input.pause();
			} finally {
				try {
					err.write("\n");
				} catch {
					// Only the cursor's line is lost.
				}
			}
		};
		const settle = (end: () => void) => {
			signal.removeEventListener("abort", onAbort);
			clearTimeout(timer);
			try {
				restore();
			} catch (thrown) {
				return reject(thrown);
			}
			end();
		};
		const onAbort = () => settle(() => reject(signal.reason));
		const onEnd = () => settle(() => (line === "" ? reject(noSecret()) : resolve(line)));
		const onError = (error: Error) => settle(() => reject(error));
		const interrupt = () => {
			try {
				restore();
			} catch (thrown) {
				return settle(() => reject(thrown));
			}
			timer = setTimeout(() => settle(() => reject(new DOMException("interrupted at the prompt", "AbortError"))), INTERRUPT_WAIT_MS);
			process.kill(process.pid, "SIGINT");
		};
		const onData = (chunk: Buffer | string) => {
			const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
			for (const ch of text) {
				if (ch === "\r" || ch === "\n") return settle(() => resolve(line));
				if (ch === "\u0003") return interrupt();
				if (ch === "\u0004") {
					if (line === "") return settle(() => reject(noSecret()));
				} else if (ch === "\u007f" || ch === "\b") {
					line = Array.from(line).slice(0, -1).join("");
				} else if (ch === "\u0015") {
					line = "";
				} else if (ch >= " ") {
					line += ch;
				}
			}
		};
		try {
			err.write(prompt);
			input.setRawMode(true);
		} catch (thrown) {
			restored = true;
			return reject(thrown);
		}
		signal.addEventListener("abort", onAbort, { once: true });
		input.on("data", onData);
		input.once("end", onEnd);
		input.once("error", onError);
		input.resume();
	});
}

// Paused-mode reads up to the first newline; what follows it goes back into the stream.
function firstLine(input: Readable, signal: AbortSignal): Promise<string> {
	if (input.readableEnded) return Promise.reject(noSecret());
	return new Promise((resolve, reject) => {
		const parts: Buffer[] = [];
		let size = 0;
		const settle = (end: () => void) => {
			input.off("readable", onReadable);
			input.off("end", onEnd);
			input.off("error", onError);
			signal.removeEventListener("abort", onAbort);
			input.pause();
			end();
		};
		const onReadable = () => {
			for (let chunk = input.read(); chunk !== null; chunk = input.read()) {
				const data: Buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
				const newline = data.indexOf(10);
				if (newline >= 0) {
					parts.push(data.subarray(0, newline));
					const rest = data.subarray(newline + 1);
					return settle(() => {
						if (rest.length > 0) input.unshift(rest);
						resolve(Buffer.concat(parts).toString("utf8"));
					});
				}
				parts.push(data);
				size += data.length;
			}
		};
		const onEnd = () => settle(() => (size === 0 ? reject(noSecret()) : resolve(Buffer.concat(parts).toString("utf8"))));
		const onError = (error: Error) => settle(() => reject(error));
		const onAbort = () => settle(() => reject(signal.reason));
		signal.addEventListener("abort", onAbort, { once: true });
		input.on("readable", onReadable);
		input.once("end", onEnd);
		input.once("error", onError);
	});
}
