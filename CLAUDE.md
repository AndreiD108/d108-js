# d108-js

The JavaScript and TypeScript library of the d108 contract (`contract.md` in the private repo
`AndreiD108/d108`), for Bun and Node: the npm package `@andreid108/d108`, one part per job,
built in the order the contract's section 9 lists them and at parity with the Go library
`d108-go`. So far: the parts that name the program and class its failures (`identity`,
`failure`), the per-app directories with atomic writes (`paths`, `atomicfile`), the log line
(`logging`), the unit of work with tracing and metrics (`work`, `tracing`, `metrics`), the
process owner with its in-process test runner (`lifecycle`, `lifecycletest`), the CLI kit
(`cli`, `clitest`, `doctor`), settings and secrets (`config`, `secrets`), the daemon's socket
and HTTP server (`socket`, `httpserver`), the updater of an app installed from release
tarballs (`updater`) and the test helper that runs `logcheck` over lines (`contracttest`).

## Scope

The whole package. Child maps: `src/logging/`, `src/work/`, `src/lifecycle/`, `src/cli/`, `src/config/`, `src/httpserver/`.

## File tree

Use this tree as a map — scan it to find the parts your task touches, then go straight there.

<!-- BEGIN FILE TREE -->
```
Makefile                      `help` first; `deps`, `lint`, the three test lanes, `test-consumers`, `sync-contract` (from ../d108)
package.json                  @andreid108/d108: one `exports` entry per part, each a .ts file; exact dev pins
tsconfig.json                 What bun init writes, plus erasableSyntaxOnly
tsconfig.node.json            Node types only, over src minus Bun-only files: what a Node consumer's tsc sees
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
consumer/                     The app make test-consumers installs the kit into; not part of the package's API
  src/
    app.ts                    Identity, settings, CLI tree (check, fail, selftest, serve, client hello), API over every part
    main.ts                   run around preload and execute
scripts/
  consumers.ts                Kit at a ref as a git+file dependency: Bun app, compiled binary, Node bundle; scenario each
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
  logging/                    The contract's log line: outputs, levels, JSON or text, dated files, 64 KiB — see src/logging/CLAUDE.md
  work/                       Unit of work: command.run, request.handled, Hono middleware, spans, job.progress — see src/work/CLAUDE.md
  tracing/                    OTel trace SDK unless OTEL_SDK_DISABLED=true: OTLP HTTP/protobuf to the local agent by default, W3C propagators
    tracing.ts                setupTracing (batch processor, identity resource, replaces a previous provider), tracingEnabled
    tracing.cases.ts          Off: no provider, no propagator, no timer
  metrics/                    OTel metric SDK under the same switch: periodic reader every 60 s, OTLP HTTP/protobuf
    metrics.ts                setupMetrics, metricsEnabled, EXPORT_INTERVAL_MS
    metrics.cases.ts          Off: no provider, no propagator, no timer
  lifecycle/                  run owns the process: start, signals, stop steps, grace, crash path, exit — see src/lifecycle/CLAUDE.md
  lifecycletest/              The stop sequence in-process for service tests: exit code, reason, failed steps, lines
    lifecycletest.ts          runInProcess: no signals, SDKs, heartbeat, crash handlers or exit; console routed while it runs
    lifecycletest.cases.ts    Order, redaction, failed steps, task errors, grace, concurrent lines, late causes; runs for logcheck
  cli/                        CLI kit over commander: tree, execute, formats, envelope, help, secret prompt — see src/cli/CLAUDE.md
  clitest/                    Test runner for a tree: exit code, stdout, stderr, decoded and raw log lines
    clitest.ts                runCli(root, args, {stdin, env, signal})
    clitest.cases.ts          env set and put back, raw lines, a non-Failure throw passes through
  doctor/                     The report behind every doctor command: program, logging, telemetry, added sections
    doctor.ts                 addSection, buildReport, reportText, reportJson (ordered); agent probe on 127.0.0.1:4318
    agentprobe.ts             dial: the probe's TCP connect (1 s bound); replaceDial for unit tests
    doctor.cases.ts           Go's doctor_test: logging from env or the logger in scope, fallback, telemetry, sections, text and JSON
  config/                     Settings from config.json and the environment by one zod schema — see src/config/CLAUDE.md
  secrets/                    The encrypted store: secrets.enc and secrets.key, d108-go's format, doctor names
    secrets.ts                openSecrets, Store (save, load, delete, names; one call at a time), key file by link
    crypto.ts                 seal and open: HKDF-SHA256 key, AES-256-GCM envelope; FormatError, OpenError
    machine.ts                readMachineId (/etc/machine-id, ioreg IOPlatformUUID), replaceMachineReader, normalize
    secrets.cases.ts          Go's secrets_test: round trip, modes, machines, peppers, damage, concurrency, doctor, golden
  socket/                     A daemon's Unix socket and the client's connection: 0700 dir, 0600 socket, owner checks
    socket.ts                 Public file: socketPath; re-exports listenSocket, checkSocket, dialSocket, socketAgent, socketFetch
    check.ts                  Path length (sun_path), owner and directory checks, fs failures; replaceOwner test hook
    listen.ts                 listenSocket: dir 0700, <path>.lock start lock, stale socket removed by rename + inode check, live refused
    dial.ts                   checkSocket, dialSocket, socketAgent (node:http Agent), socketFetch (Bun fetch unix); no daemon names start
  httpserver/                 HTTP server over Hono, Bun and Node entries: healthz, envelopes, CORS, TCP or socket — see src/httpserver/CLAUDE.md
  updater/                    Updates a tarball-installed app with no root, auto or manual: versions/<tag> beside, a current link
    updater.ts                createUpdater (check, update, start, history), updateSettings; the install layout in its head comment
    feed.ts                   Releases feed: release, asset name per OS and arch, SHA256SUMS, download; token to the API only
    layout.ts                 Install folder: versions, current link switch, versions/.lock (guarded break), downloads, prune, history
    command.ts                updateCommands: `update [version] [--check]`, `updates history`
    updater.cases.ts          Check table, asset names, each failed step leaves the install, token, mode, interval, auto loop
    layout.cases.ts           Running version via the link, what prune keeps, dead download folders, history, lock and its break
    command.cases.ts          update --check, a named version, --check with a version refused, history text
  contracttest/               Test helper: log lines through the logcheck binary on PATH
    contracttest.ts           findLogcheck, checkLines (one run over a temp file; throws with the report), LOGCHECK_INSTALL
    contracttest.cases.ts     No binary on PATH, first executable wins, a line with no newline throws before any run
  internal/                   Not in `exports`
    harness/                  Checks on the test setup itself
      runtime.cases.ts        Fails when a lane runs under the other runtime
      entries.cases.ts        Fails when a cases file lacks its Bun or its Vitest entry
    otel/                     What tracing, metrics and work share
      otel.ts                 ENDPOINT_VAR, DISABLED_VAR, default endpoint, signalUrl, enabled, failFastWhenRefused, resourceFor, ensureContextManager, installDiagnostics (SDK errors as WARN lines)
      shutdown.ts             Shutdown type, boundedShutdown (one stop, a timeout Failure past the bound)
      otel.cases.ts           Resource attributes, the switch, diagnostics to lines, bounded shutdown
    itest/                    The integration lane's check that a test ran
      report.ts               readReport (JUnit of bun test and of Vitest), verdict (exit code, SKIP lines)
      report.cases.ts         Both report shapes, all skipped, one ran, failed run, no report
test/
  suite.ts                    Suite: the runner surface a cases file gets (describe, test, skipIf, expect matchers, runtime)
  bun.ts                      bun:test as a Suite
  vitest.ts                   Vitest as a Suite
  helpers.ts                  withTempDir, withEnv, withEnvAsync, rejection; no runner import
  logs.ts                     Logging cases' shared parts: GOLDEN identity, fixed clock, capture, parse, one, cutParts
  corpus.ts                   loadCorpus and corpusRunner: one case of contract/cases.json through a logger, units through work
  otel.ts                     withTracer (in-memory SDK as the global provider), attrText, a fixed parent traceparent, closedEndpoint, countCalls, sendTo
  preload.ts                  OTEL_SDK_DISABLED=true for every test run (bunfig preload, Vitest setupFiles)
  handles.ts                  countTimers: setTimeout and setInterval calls a body makes
  children.ts                 onPath, compileWithBun, silentServer (accepts, never answers): for cases that start children
  clitree.ts                  The sample tool of the CLI cases (Go's cli_test tree): SAMPLE_ID, sampleTree
  config.ts                   The config cases' sample schema, withConfig (own Config folder, clean variables), settings
  updater.ts                  The updater cases' installed app: installApp, sha256, localAsset, APP, REPO
  integration/
    contract.cases.ts         Each file under contract/ equals its source in ../d108
    contracttest.cases.ts     checkLines with shell-script logchecks (exit 0, 1, 2, killed, one run), then the real one
    logging.cases.ts          logcheck over the corpus and odd values; 8 processes on one file; a child's stdout, stderr, default file
    log-child.ts              The child process of logging.cases.ts: burst into a file, two lines by environment, flood a pipe
    otel.cases.ts             Collector gets a 24-unit span tree and metrics, TRACEPARENT to a child; bounded shutdown on dead endpoints
    otel-child.ts             The child process of otel.cases.ts: tree, stall, parent and inner modes
    lifecycle.cases.ts        run per scenario in a child: exits, signals, forcing, flush bounds, crash path, compiled crash stack
    lifecycle-child.ts        The child process of lifecycle.cases.ts: one scenario by D108_LIFECYCLE_SCENARIO
    cli.cases.ts              Sample tree under run in a child and compiled: exits, envelopes, SIGINT, 4 MiB; secret on a pty; probe
    cli-child.ts              The child process of cli.cases.ts: the sample tree under run plus big, hold, secret-hold
    cli-pty-driver.ts         Bun-only driver: runs a child on a pseudo-terminal, types keys, reads echo with stty
    secrets.cases.ts          two processes' first saves at once end with one key
    secrets-child.ts          The child process of secrets.cases.ts: one save at a given start time
    socket.cases.ts           listenSocket and dial on real sockets: modes, stale, live, two at once, other owner, long path, no daemon
    httpserver.cases.ts       Each entry over TCP and socket: case set, upload limit, stream stop, drain; children under run, compiled
    httpserver-wire.ts        node:http client and paced upload, liveApi (cookies, upload, events, gate), child start, log reading
    httpserver-child.ts       The child process of httpserver.cases.ts: a server under run on the entry and socket the env names
    httpserver-page.ts        Bun-only routes for the child: the imported page
    updater.cases.ts          Local feed, real tarballs: manual, auto over two starts, step down, cut download, token, race, switch fail
    updater-feed.ts           The local feed: API and storage servers on node:http; makeRelease tars a release with SHA256SUMS
    page/
      index.html              The page fixture served from Bun.serve routes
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
- A new part adds its `exports` entry, its tree rows (here, or in its folder's child map) and its name in `README.md`.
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
