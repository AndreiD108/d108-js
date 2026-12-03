# logging

The `./logging` part: the contract's log line, its outputs and limits. See `../../CLAUDE.md` for the package's rules on parts and tests.

## Scope

Everything under `src/logging/`. No nested maps.

## File tree

Use this tree as a map — scan it to find the parts your task touches, then go straight there.

<!-- BEGIN FILE TREE -->
```
logging.ts         Public file: createLogger, resolveLogSettings, checkLogSettings; re-exports context, flatten, runtimeInfo, limits
logger.ts          Logger type and options; buildLogger over an injected System; fixed keys, attribute layers, log.fallback; never throws
logger.cases.ts    Line bytes, severities, event, with, span ids, level variables, bad settings, text on stderr, fallback, runtime
line.ts            Line (ordered keys), key rules (attr.<key>, 128 bytes, last wins), Error as exception.* with cause chain, flatten
value.ts           shapeOf: what each JS value becomes (scalar, members, array, error, nothing); JSON text of arrays; cycles and depth
value.cases.ts     One case per kind of value, the key rules, errors and their cause chains
truncate.ts        64 KiB limit: longest string cut in the middle with the sentinel, 256-byte floor, UTF-8 boundaries
truncate.cases.ts  Longest first, ties, each value once, 2- and 4-byte characters, a line that cannot fit, sentinel digits
text.ts            Text rendering for stderr: local time, severity, event or body, key=value, long values on own lines
files.ts           Sinks, all synchronous: WriterSink, FdSink (EAGAIN wait), FileSink (dated files, cap, log.capped, log.dropped, retention)
files.cases.ts     Rollover and modes, size cap, dropped count, short write, retention; FdSink short writes and EAGAIN
output.ts          Settings and resolveSettings: LOG_OUTPUT and LOG_LEVEL order, journal and container detection, usage Failure
output.cases.ts    Variable order, identity prefix, journal and container detection over temp files, bad values, testEnv
context.ts         AsyncLocalStorage carrier: withAttrs, AttrSet and withAttrSet, currentAttrs, withLogger, currentLogger
context.cases.ts   Precedence record > unit > logger, nested sets, 8 parallel units over await and timers, withLogger
golden.cases.ts    The corpus's 16 cases: each written line equals the expected object
clock.ts           Nanosecond clock (wall millisecond plus monotonic digits), timestamp, utcDate, parseInstant
clock.cases.ts     Timestamp format, UTC date, anchoring again after a sleep or a clock change
runtime.ts         runtimeInfo: bun before node, for process.runtime.*
```
<!-- END FILE TREE -->
