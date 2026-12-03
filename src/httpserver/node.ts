// The Node entry of the HTTP server (the "default" export condition): node:http through
// @hono/node-server, for Node, Electron and bundles that target Node.
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createAdaptorServer } from "@hono/node-server";
import type { Env, Hono, Schema } from "hono";
import { type Fetch, HEADERS_TIMEOUT_MS, type HttpServer, IDLE_TIMEOUT_MS, type Listening, type ServeOptions, serveWith, type Target } from "./server.ts";

export {
	DEFAULT_ADDRESS,
	HEADERS_TIMEOUT_MS,
	type HttpServer,
	IDLE_TIMEOUT_MS,
	SHUTDOWN_GRACE_MS,
	type ServeOptions,
} from "./server.ts";

/**
 * Serves api, a Hono app with its routes in place, on options.address or options.socket. Ahead of
 * the app: GET /healthz answers "ok" with no line, httpUnit writes one request.handled per
 * request, and options.cors answers browsers. Every error leaves as the error envelope: 404, 405
 * with Allow, 400 for a malformed JSON body (c.req.json), the class's status for a thrown Failure,
 * 500 without details for anything else. With options.app the server's stop is the run's stop
 * step "http"; fn then awaits server.closed. This is the node:http entry: options.routes (Bun
 * page routes) is a TypeError here. A Failure when it cannot listen: conflict for an address or
 * socket in use.
 */
export function serve<E extends Env, S extends Schema, P extends string>(api: Hono<E, S, P>, options: ServeOptions = {}): Promise<HttpServer> {
	if (options.routes !== undefined) {
		throw new TypeError("serve: the routes option needs Bun.serve, and this process loaded the Node entry of @andreid108/d108/httpserver");
	}
	return serveWith(listen, api, options);
}

async function listen(fetch: Fetch, target: Target): Promise<Listening> {
	const server = createAdaptorServer({ fetch, overrideGlobalObjects: false }) as Server;
	server.headersTimeout = HEADERS_TIMEOUT_MS;
	server.keepAliveTimeout = IDLE_TIMEOUT_MS;
	server.requestTimeout = 0;
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		const listening = () => {
			server.off("error", reject);
			resolve();
		};
		if ("socket" in target) server.listen(target.socket, listening);
		else server.listen(target.port, target.hostname, listening);
	});
	const closed = new Promise<void>((resolve) => server.once("close", () => resolve()));
	let closing = false;
	// close() ends only the connections idle at that moment; one kept alive after its response would hold it open.
	server.on("request", (_req, res) =>
		res.on("finish", () => {
			if (closing) setImmediate(() => server.closeIdleConnections());
		}),
	);
	return {
		port: "socket" in target ? undefined : (server.address() as AddressInfo).port,
		stop: (force) => {
			if (!closing) {
				closing = true;
				server.close();
			}
			if (force) server.closeAllConnections();
			return closed;
		},
	};
}
