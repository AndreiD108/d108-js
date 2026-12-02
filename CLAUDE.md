# d108-js

The JavaScript and TypeScript library of the d108 contract (`contract.md` in the private repo
`AndreiD108/d108`), for Bun and Node: the npm package `@andreid108/d108`, one part per job,
built in the order the contract's section 9 lists them and at parity with the Go library
`d108-go`. So far: the parts that name the program and class its failures (`identity`,
`failure`), the per-app directories with atomic writes (`paths`, `atomicfile`), the log line
(`logging`), the unit of work with tracing and metrics (`work`, `tracing`, `metrics`), the
process owner with its in-process test runner (`lifecycle`, `lifecycletest`) and the test
helper that runs `logcheck` over lines (`contracttest`).

## Scope

The whole package. No child maps.

## File tree

Use this tree as a map — scan it to find the parts your task touches, then go straight there.

<!-- BEGIN FILE TREE -->
```
Makefile                      `help` first; `deps`, `lint`, the three test lanes, `sync-contract` (copies from ../d108)
package.json                  @andreid108/d108: one `exports` entry per part, each a .ts file; exact dev pins
tsconfig.json                 What bun init writes, plus erasableSyntaxOnly
biome.json                    Recommended rules plus the two promise rules as errors; no formatter; leaves out the bad file
bunfig.toml                   Exact pins, the 7-day release age, unit tests under src/, no .env loading
bunfig.integration.toml       The integration lane's test root under Bun
vitest.config.ts              Node unit lane: src/**/*.vitest.ts
vitest.integration.config.ts  Node integration lane: test/integration/**/*.vitest.ts
contract/                     Copies from ../d108; never edited here
  cases.json                  The golden corpus of log lines
  log-line.schema.json        The JSON schema of a log line
  secrets.json                One secrets envelope with its inputs and plaintext
lint/                         The check that Biome's promise rules ran
  bad-promise.ts              Breaks both promise rules on purpose
  probe.json                  Extends biome.json and takes the bad file in
  probe.sh                    Fails make lint when Biome does not report both rules on the bad file
scripts/
  lane.ts                     Runs a lane under the runtime that starts it (bun test, or Vitest on Node); exit code from itest
src/
  identity/                   service.name, service.version, service.instance.id (ULID), pid, env prefix
    identity.ts               Identity type, createIdentity (name check), envPrefix, envPrefixFor
    identity.cases.ts         Fields, prefix rules, bad names throw
    version.ts                Version: BUILD_VERSION define > git revision of the running checkout (-dirty) > dev; once per process
    version.cases.ts          git status parsing table, stamp wins without asking git
    ulid.ts                   newUlid: 48-bit time, 80 random bits, Crockford base32
    ulid.cases.ts             The specification's time example, bit order, size limits
  failure/                    Classed errors, the shared exit-code table 0–8 plus 130 and 143, the stderr envelope
    failure.ts                Failure, registerClass (9–125), codeOf, toFailure, classOf, hasClass, exitCode, envelope, writeEnvelope, HANGUP_EXIT_CODE
    failure.cases.ts          Table, class of plain, abort and timeout errors through cause chains, register limits, envelope shape
  paths/                      The six per-app directories on Linux and macOS, env overrides
    paths.ts                  pathsFor with the prefix option (no trailing underscore), testEnv; re-exports the Paths type
    resolve.ts                Paths type; resolvePaths over an injected environment, platform, home and uid
    paths.cases.ts            Defaults per platform, resolution order, process env through pathsFor, testEnv, prefix form
  atomicfile/                 Temp file, sync and rename writes
    atomicfile.ts             writeFileAtomic(path, data, mode); creates the parent 0700
    atomicfile.cases.ts       Modes, overwrite, no temp left, target kept on failure, failed rename
  logging/                    The contract's log line: output and level from the environment, JSON or text, dated files, 64 KiB limit
    logging.ts                Public file: createLogger, resolveLogSettings, checkLogSettings; re-exports context, flatten, runtimeInfo, limits
    logger.ts                 Logger type and options; buildLogger over an injected System; fixed keys, attribute layers, log.fallback; never throws
    logger.cases.ts           Line bytes, severities, event, with, span ids, level variables, bad settings, text on stderr, fallback, runtime
    line.ts                   Line (ordered keys), key rules (attr.<key>, 128 bytes, last wins), Error as exception.* with cause chain, flatten
    value.ts                  shapeOf: what each JS value becomes (scalar, members, array, error, nothing); JSON text of arrays; cycles and depth
    value.cases.ts            One case per kind of value, the key rules, errors and their cause chains
    truncate.ts               64 KiB limit: longest string cut in the middle with the sentinel, 256-byte floor, UTF-8 boundaries
    truncate.cases.ts         Longest first, ties, each value once, 2- and 4-byte characters, a line that cannot fit, sentinel digits
    text.ts                   Text rendering for stderr: local time, severity, event or body, key=value, long values on own lines
    files.ts                  Sinks, all synchronous: WriterSink, FdSink (EAGAIN wait), FileSink (dated files, cap, log.capped, log.dropped, retention)
    files.cases.ts            Rollover and modes, size cap, dropped count, short write, retention; FdSink short writes and EAGAIN
    output.ts                 Settings and resolveSettings: LOG_OUTPUT and LOG_LEVEL order, journal and container detection, usage Failure
    output.cases.ts           Variable order, identity prefix, journal and container detection over temp files, bad values, testEnv
    context.ts                AsyncLocalStorage carrier: withAttrs, AttrSet and withAttrSet, currentAttrs, withLogger, currentLogger
    context.cases.ts          Precedence record > unit > logger, nested sets, 8 parallel units over await and timers, withLogger
    golden.cases.ts           The corpus's 16 cases: each written line equals the expected object
    clock.ts                  Nanosecond clock (wall millisecond plus monotonic digits), timestamp, utcDate, parseInstant
    clock.cases.ts            Timestamp format, UTC date, anchoring again after a sleep or a clock change
    runtime.ts                runtimeInfo: bun before node, for process.runtime.*
  work/                       Unit of work: command.run, request.handled, the Hono middleware, a span per unit, TRACEPARENT, job.progress
    work.ts                   Public file: re-exports command, request, add, httpUnit, childEnv, Progress and their constants
    unit.ts                   command and request (callback units in the span and an AttrSet), add, outcome, span attributes equal the line
    unit.cases.ts             Outcomes and exit codes, logger from withLogger, TRACEPARENT parent, active span parent, roots, span attributes
    http.ts                   httpUnit: Hono middleware; traceparent header, Caller-Id, route pattern, exception to 500, client gone
    http.cases.ts             Route patterns, exceptions, HTTPException, 5xx, abort, 404, trace header, span name, 24 requests at once
    env.ts                    childEnv: TRACEPARENT and TRACESTATE of the active span for a child process
    env.cases.ts              No span gives nothing; sampled and unsampled spans, trace state
    progress.ts               Progress: job.progress every total/20, every 10 s, at the total; ULID job.id
    progress.cases.ts         Twentieths, last item, small and unknown totals, the interval on a hand clock
  tracing/                    OTel trace SDK when OTEL_EXPORTER_OTLP_ENDPOINT is set: OTLP HTTP/protobuf, W3C propagators
    tracing.ts                setupTracing (batch processor, identity resource, replaces a previous provider), tracingEnabled
    tracing.cases.ts          Off: no provider, no propagator, no timer
  metrics/                    OTel metric SDK under the same switch: periodic reader every 60 s, OTLP HTTP/protobuf
    metrics.ts                setupMetrics, metricsEnabled, EXPORT_INTERVAL_MS
    metrics.cases.ts          Off: no provider, no propagator, no timer
  lifecycle/                  run owns the process: process.start, signals, stop steps, tasks, grace, heartbeat, crash path, exit
    lifecycle.ts              Public file: run, RunOptions; re-exports App, AppFn, Reason and the constants
    sequence.ts               Sequence: causes, tasks, stop steps in reverse, grace and forcing, flush bound, process.stop and crash lines
    start.ts                  commandArgs (redactFlags), writeStart: the process.start line
    console.ts                routeConsole: console.debug/log/info/warn/error as log lines, an Error as exception.*
    crash.ts                  catchCrashes (uncaughtException, unhandledRejection), writeCrash with its stderr fallback
    signals.ts                watchSignals (SIGINT 130, SIGTERM 143, SIGHUP 129, a later one forces), heartbeat
    state.ts                  runGuard: whether run was called in this process
    lifecycle.cases.ts        Redaction table, forcing and flush cuts, flush bound, heartbeat, crash line and fallback, console
  lifecycletest/              The stop sequence in-process for service tests: exit code, reason, failed steps, lines
    lifecycletest.ts          runInProcess: no signals, SDKs, heartbeat, crash handlers or exit; console routed while it runs
    lifecycletest.cases.ts    Order, redaction, failed steps, task errors, grace, concurrent lines, late causes; runs for logcheck
  contracttest/               Test helper: log lines through the logcheck binary on PATH
    contracttest.ts           findLogcheck, checkLines (one run over a temp file; throws with the report), LOGCHECK_INSTALL
    contracttest.cases.ts     No binary on PATH, first executable wins, a line with no newline throws before any run
  internal/                   Not in `exports`
    harness/                  Checks on the test setup itself
      runtime.cases.ts        Fails when a lane runs under the other runtime
      entries.cases.ts        Fails when a cases file lacks its Bun or its Vitest entry
    otel/                     What tracing, metrics and work share
      otel.ts                 ENDPOINT_VAR, signalUrl, enabled, resourceFor, ensureContextManager, installDiagnostics (SDK errors as WARN lines)
      shutdown.ts             Shutdown type, boundedShutdown (one stop, a timeout Failure past the bound)
      otel.cases.ts           Resource attributes, the switch, diagnostics to lines, bounded shutdown
    itest/                    The integration lane's check that a test ran
      report.ts               readReport (JUnit of bun test and of Vitest), verdict (exit code, SKIP lines)
      report.cases.ts         Both report shapes, all skipped, one ran, failed run, no report
test/
  suite.ts                    Suite: the runner surface a cases file gets (describe, test, skipIf, expect matchers, runtime)
  bun.ts                      bun:test as a Suite
  vitest.ts                   Vitest as a Suite
  helpers.ts                  withTempDir, withEnv, rejection; no runner import
  logs.ts                     Logging cases' shared parts: GOLDEN identity, fixed clock, capture, parse, one, cutParts
  corpus.ts                   loadCorpus and corpusRunner: one case of contract/cases.json through a logger, units through work
  otel.ts                     withTracer (in-memory SDK as the global provider), attrText, a fixed parent traceparent, closedEndpoint, countCalls
  handles.ts                  countTimers: setTimeout and setInterval calls a body makes
  children.ts                 onPath, compileWithBun, silentServer (accepts, never answers): for cases that start children
  integration/
    contract.cases.ts         Each file under contract/ equals its source in ../d108
    contracttest.cases.ts     checkLines with shell-script logchecks (exit 0, 1, 2, killed, one run), then the real one
    logging.cases.ts          logcheck over the corpus and odd values; 8 processes on one file; a child's stdout, stderr, default file
    log-child.ts              The child process of logging.cases.ts: burst into a file, two lines by environment, flood a pipe
    otel.cases.ts             Collector gets a 24-unit span tree and metrics, TRACEPARENT to a child; bounded shutdown on dead endpoints
    otel-child.ts             The child process of otel.cases.ts: tree, stall, parent and inner modes
    lifecycle.cases.ts        run per scenario in a child: exits, signals, forcing, flush bounds, crash path, compiled crash stack
    lifecycle-child.ts        The child process of lifecycle.cases.ts: one scenario by D108_LIFECYCLE_SCENARIO
```
<!-- END FILE TREE -->

`README.md` is one paragraph that lists the parts; a new part adds its name there.

## Discipline

- Source code files cap at ~500 lines (tests included). Split by concern if crossing.
- Above rule applies even to files you have not authored yourself. If you touch it, you fix it.
- A directory's listing — its files and its subdirectories with their one-liners — reads as the complete picture of one module at that level.
- CLAUDE.md file trees mirror reality. Update the relevant CLAUDE.md in the same change as a file add/remove/rename/repurpose.
- Tree descriptions: few words, elliptical, what the file is or a rough overview of its contents — not a sentence; ≤120 chars.
- Directories with their own CLAUDE.md get a folder summary, not a recursive tree.
- New dependencies: release at least 7 days old, project at least 1,000 GitHub stars and 6 months old. Otherwise write the code in this repo, or ask the user. Private and own repos exempt.

## JS rules

@~/.local/lib/d108/js-rules/kit.md

## Parts

- A part is the folder `src/<part>/`. Its public surface is the one file `package.json` names
  under `exports` (`./<part>` to `./src/<part>/<part>.ts`); any other file in the folder is
  internal, since a consumer cannot import a path `exports` does not list.
- A new part adds its `exports` entry, its tree rows here and its name in `README.md`.
- Exported names carry a `/** */` comment: an agent reads the API through LSP hover, and there
  are no other usage docs.
- The Go package of the same name in `../d108-go` is the model for behaviour and for which
  cases are tested. The API is TypeScript's own shape: options objects, a thrown `TypeError` or
  `RangeError` where Go panics, `Error.cause` where Go wraps.

## Tests

- Every `x.cases.ts` exports `cases(suite: Suite)` and has two four-line entries beside it,
  `x.test.ts` (Bun) and `x.vitest.ts` (Node), which this map does not list
  (`.claude-md-ignore`). Copy a neighbour's pair for a new cases file; the unit lane fails
  while one of the two is missing.
- `test/suite.ts` names what a case may use from a runner. To add a matcher or a hook, add it
  to `Suite` and run `make lint`: `test/bun.ts` and `test/vitest.ts` assign each runner to the
  type with no cast, so `tsc` fails when either runner lacks it. Do not add a cast there.
- Under `bun test` every test file shares one process and one copy of each module; under Vitest
  each file gets its own. A case that changes module state (`registerClass`) must pass both
  ways.
- An integration case skips with `test.skipIf(<what is absent>)` and names what is missing in
  its own name or a `describe` around it: `"… [missing: logcheck on PATH]"`.

## Contract

- The files under `contract/` are copies; edit the sources in `../d108` and run
  `make sync-contract`. The integration lane fails while one differs.
- This package is public (MIT); the contract repo `d108` is private. Nothing here imports it:
  reads of `../d108` live in `test/integration/` and skip when the checkout is absent.
- Releases are plain tags `vX.Y.Z` on `main`; none exists yet.
- `service.version` (contract section 9.4) in JS: the `BUILD_VERSION` the app's build defines;
  without it the git revision of the checkout the entry script is in, `-dirty` with changes;
  else `dev`. Go's module-version step has no counterpart.

## Make and test lanes

- `make` with no target prints the targets (`help` is first): `deps`, `lint`, `test`,
  `test-node`, `test-integration`, `sync-contract`. No build, no install: a release is a tag.
- `test-integration` runs `test/integration/` under Bun and then under Node, each through
  `scripts/lane.ts`, which fails the lane when every test skipped.
- Tests never touch the user's real config, data or logs: set the `<APP>_*_DIR` variables under
  a temp dir (`testEnv` from `paths`, `withEnv` and `withTempDir` from `test/helpers.ts`).
