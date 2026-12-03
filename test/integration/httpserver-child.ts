// The child process of httpserver.cases.ts: a server under run on the entry D108_HTTP_ENTRY (bun
// or node), on D108_HTTP_SOCKET or a free port. It writes "READY <url>" on stdout once it listens.
// Routes: a list, an endless event stream, a slow request, a stop request, and with D108_HTTP_PAGE=1 a
// page in Bun.serve's routes.
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { Identity } from "../../src/identity/identity.ts";
import { newUlid } from "../../src/identity/ulid.ts";
import { run } from "../../src/lifecycle/lifecycle.ts";
import { serve as serveBun } from "../../src/httpserver/bun.ts";
import { serve as serveNode } from "../../src/httpserver/node.ts";

const id: Identity = { name: "httpserver-test", version: "1.0.0", instanceId: newUlid(), pid: process.pid, prefix: "" };

run(id, async (app) => {
	const api = new Hono();
	api.get("/v1/events", (c) =>
		streamSSE(c, async (stream) => {
			// stop does not wait for this callback to return; onAbort runs while the stream ends.
			stream.onAbort(() => app.log.info("stream aborted"));
			let n = 0;
			while (!stream.aborted) {
				await stream.writeSSE({ data: String(n++) });
				await stream.sleep(50);
			}
		}),
	);
	api.get("/v1/things", (c) => c.json([]));
	api.get("/v1/slow", async (c) => {
		app.log.info("slow request started");
		await new Promise((resolve) => setTimeout(resolve, 500));
		return c.json({ done: true });
	});
	api.post("/v1/stop", (c) => {
		setTimeout(() => app.stop(), 10);
		return c.body(null, 202);
	});
	const pages = process.env.D108_HTTP_PAGE === "1" ? (await import("./httpserver-page.ts")).routes : undefined;
	const serve = process.env.D108_HTTP_ENTRY === "bun" ? serveBun : serveNode;
	const socket = process.env.D108_HTTP_SOCKET;
	const server = await serve(api, {
		app,
		...(socket === undefined ? { address: "127.0.0.1:0" } : { socket }),
		...(pages === undefined ? {} : { routes: pages }),
	});
	process.stdout.write(`READY ${server.url}\n`);
	await server.closed;
});
