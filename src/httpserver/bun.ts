// The Bun entry of the HTTP server (the "bun" export condition): Bun.serve, with page routes.
import type { Env, Hono, Schema } from "hono";
import { type Fetch, type HttpServer, IDLE_TIMEOUT_MS, type Listening, type ServeOptions, serveWith, type Target } from "./server.ts";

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
 * step "http"; fn then awaits server.closed. This is the Bun.serve entry: options.routes go to
 * Bun.serve ahead of the app (a page from an imported index.html), with no line and no CORS.
 * A Failure when it cannot listen: conflict for an address or socket in use.
 */
export function serve<E extends Env, S extends Schema, P extends string>(api: Hono<E, S, P>, options: ServeOptions = {}): Promise<HttpServer> {
	return serveWith((fetch, target) => listen(fetch, target, options), api, options);
}

function listen(fetch: Fetch, target: Target, options: ServeOptions): Promise<Listening> {
	const config = {
		...("socket" in target ? { unix: target.socket } : { hostname: target.hostname, port: target.port }),
		// A response still streaming must not end at the idle timeout.
		fetch: (request: Request, server: Bun.Server<undefined>) => {
			server.timeout(request, 0);
			return fetch(request);
		},
		development: options.development ?? false,
		// Bun turns SO_REUSEPORT on with development: false, so a second server binds a used port.
		reusePort: false,
		idleTimeout: IDLE_TIMEOUT_MS / 1000,
		...(options.routes === undefined ? {} : { routes: options.routes }),
	} as Parameters<typeof Bun.serve>[0];
	const server = Bun.serve(config);
	let closing: Promise<void> | undefined;
	return Promise.resolve({
		port: "socket" in target ? undefined : server.port,
		stop: (force) => {
			const stopped = server.stop(force);
			closing ??= stopped;
			return force ? Promise.all([stopped, closing]).then(() => {}) : closing;
		},
	});
}
