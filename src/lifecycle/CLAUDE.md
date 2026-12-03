# lifecycle

The `./lifecycle` part: `run` owns the process from `process.start` to the exit: signals, stop steps, tasks, grace, heartbeat, the crash path. See `../../CLAUDE.md` for the package's rules on parts and tests.

## Scope

Everything under `src/lifecycle/`. No nested maps.

## File tree

Use this tree as a map — scan it to find the parts your task touches, then go straight there.

<!-- BEGIN FILE TREE -->
```
lifecycle.ts        Public file: run, RunOptions; re-exports App, AppFn, Reason and the constants
sequence.ts         Sequence: causes, tasks, stop steps in reverse, grace and forcing, flush bound, process.stop and crash lines
start.ts            commandArgs (redactFlags), writeStart: the process.start line
console.ts          routeConsole: console.debug/log/info/warn/error as log lines, an Error as exception.*
crash.ts            catchCrashes (uncaughtException, unhandledRejection), writeCrash with its stderr fallback
signals.ts          watchSignals (SIGINT 130, SIGTERM 143, SIGHUP 129, a later one forces), heartbeat
state.ts            runGuard: whether run was called in this process
lifecycle.cases.ts  Redaction table, forcing and flush cuts, flush bound, heartbeat, crash line and fallback, console
```
<!-- END FILE TREE -->
