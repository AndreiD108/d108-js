# httpserver

The `./httpserver` part: one HTTP server over Hono with two entries behind the package's export conditions, `bun.ts` (Bun.serve) and `node.ts` (node:http). See `../../CLAUDE.md` for the package's rules on parts and tests.

## Scope

Everything under `src/httpserver/`. No nested maps.

## File tree

Use this tree as a map — scan it to find the parts your task touches, then go straight there.

<!-- BEGIN FILE TREE -->
```
server.ts        Shared: options and types, serveWith (listen, drain, stop), buildRoot, CORS, Drain, Streams, parseAddress
errors.ts        404 and 405 (router match, Allow), onError (HTTPException, Failure status), malformed JSON as usage
bun.ts           Bun entry ("bun" condition): Bun.serve with page routes, no reusePort, idle timeout off per request
node.ts          Node entry ("default" condition): node:http via @hono/node-server; kept-alive closed at stop; no routes
server.cases.ts  sampleApi; healthz, 404, 405, bad JSON, Failure and Error answers, CORS, context across await, stream end
```
<!-- END FILE TREE -->
