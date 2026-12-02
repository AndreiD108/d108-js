// The unit of work of contract.md section 4: one wide event per CLI command run (command.run)
// and per handled request (request.handled, from the Hono middleware or from request for a
// socket or RPC server), a span that continues the caller's trace, attributes gathered while
// the unit runs, TRACEPARENT for child processes and job.progress for long jobs. It works
// without lifecycle and without setupTracing; with tracing off the span records nothing and a
// line carries only ids a caller passed in.
//
//	await command("index rebuild", flags, async () => { add({ "index.size": n }); }, { logger: log });
//	app.use(httpUnit({ logger: log }));
//	await request("get-plot", () => handle(req), { logger: log, traceparent: req.traceparent, caller: req.callerId });
//	spawn(cmd, args, { env: { ...process.env, ...childEnv() } });
export { childEnv, TRACEPARENT_VAR, TRACESTATE_VAR } from "./env.ts";
export { CALLER_ID_HEADER, httpUnit } from "./http.ts";
export { PROGRESS_INTERVAL_MS, Progress, type ProgressOptions } from "./progress.ts";
export { add, command, type Outcome, type RequestOptions, request, TRACER_NAME, type UnitOptions } from "./unit.ts";
