// doctor's one TCP connect to the local collector, replaceable so unit tests make no connection.
import { connect } from "node:net";

/** Resolves when host:port accepts a TCP connection within timeoutMs; rejects with the reason otherwise. */
export type Dial = (host: string, port: number, timeoutMs: number) => Promise<void>;

function tcpDial(host: string, port: number, timeoutMs: number): Promise<void> {
	return new Promise((resolve, reject) => {
		const socket = connect({ host, port });
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error(`no answer within ${timeoutMs} ms`));
		}, timeoutMs);
		socket.once("connect", () => {
			clearTimeout(timer);
			socket.destroy();
			resolve();
		});
		socket.once("error", (error) => {
			clearTimeout(timer);
			socket.destroy();
			reject(error);
		});
	});
}

let current: Dial = tcpDial;

export function dial(host: string, port: number, timeoutMs: number): Promise<void> {
	return current(host, port, timeoutMs);
}

/** Replaces the dial until the returned function restores the previous one. */
export function replaceDial(dial: Dial): () => void {
	const previous = current;
	current = dial;
	return () => {
		current = previous;
	};
}
