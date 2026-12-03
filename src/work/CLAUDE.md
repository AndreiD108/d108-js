# work

The `./work` part: the unit of work (`command.run`, `request.handled`), the Hono middleware `httpUnit`, a span per unit, TRACEPARENT for children, `job.progress`. See `../../CLAUDE.md` for the package's rules on parts and tests.

## Scope

Everything under `src/work/`. No nested maps.

## File tree

Use this tree as a map — scan it to find the parts your task touches, then go straight there.

<!-- BEGIN FILE TREE -->
```
work.ts            Public file: re-exports command, request, add, httpUnit, childEnv, Progress and their constants
unit.ts            command and request (callback units in the span and an AttrSet), add, outcome, span attributes equal the line
unit.cases.ts      Outcomes and exit codes, logger from withLogger, TRACEPARENT parent, active span parent, roots, span attributes
http.ts            httpUnit: Hono middleware; traceparent header, Caller-Id, route pattern, exception to 500, client gone
http.cases.ts      Route patterns, exceptions, HTTPException, 5xx, abort, 404, trace header, span name, 24 requests at once
env.ts             childEnv: TRACEPARENT and TRACESTATE of the active span for a child process
env.cases.ts       No span gives nothing; sampled and unsampled spans, trace state
progress.ts        Progress: job.progress every total/20, every 10 s, at the total; ULID job.id
progress.cases.ts  Twentieths, last item, small and unknown totals, the interval on a hand clock
```
<!-- END FILE TREE -->
