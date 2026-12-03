# cli

The `./cli` part: the CLI kit over commander. See `../../CLAUDE.md` for the package's rules on parts and tests.

## Scope

Everything under `src/cli/`. No nested maps.

## File tree

Use this tree as a map — scan it to find the parts your task touches, then go straight there.

<!-- BEGIN FILE TREE -->
```
cli.ts            Public file: root, group, leaf, execute, output and the scope accessors, readSecret; Command type
tree.ts           root (--format, help, doctor), group, leaf (action wrapped), showHelp; trees, formats, actions
execute.ts        execute: one run with given streams, classing before a leaf, command.run for usage, envelope
leaf.ts           runLeaf: format check and action in one command unit; flagsOf for args.flags
errors.ts         usage, incomplete (details.commands), classify (commander, parse, hook), withCommand
context.ts        AsyncLocalStorage scope of a run: output, stdin, stderr, abortSignal, commandPath, paths
output.ts         Format, Output (json once, jsonl, text), formatList, fdWriter (synchronous, EAGAIN wait)
help.ts           houseHelp: Go kit's layout with Formats and Arguments blocks
secret.ts         readSecret: raw mode on a terminal (Enter, Backspace, Ctrl+U/D/C), first line of piped stdin
cli.cases.ts      Go's cli_test cases over the sample tree: formats, envelopes, usage table, hooks, help, doctor
context.cases.ts  Scope accessors, use line; readSecret piped (rest unread, abort) and on a fake terminal (keys)
output.cases.ts   json once, no JSON form, writer failure as internal, formatList, fdWriter whole writes
```
<!-- END FILE TREE -->
