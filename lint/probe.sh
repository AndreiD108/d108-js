#!/bin/sh
# Check that Biome's promise rules ran: lint/bad-promise.ts breaks both, so both must be reported.
#   sh lint/probe.sh   (make lint runs it after the lint of the repo)
set -eu
cd "$(dirname "$0")/.."

out=$(bun run --bun biome lint --config-path=lint/probe.json --reporter=github lint/bad-promise.ts 2>&1 || true)
for rule in noFloatingPromises noMisusedPromises; do
	case $out in
	*"/$rule,"*) ;;
	*)
		case $(pwd) in
		*/.cache | */.cache/*) why="This checkout's path has a .cache folder in it ($(pwd)), and there Biome's type-aware rules report nothing. Run make lint in a checkout outside it." ;;
		*) why="Check that biome.json still sets $rule to \"error\"; after a Biome upgrade, check that the rule kept its name." ;;
		esac
		printf '%s\n' "lint: Biome did not report $rule in lint/bad-promise.ts, so the promise rules did not run and the clean lint above proves nothing. $why" >&2
		exit 1
		;;
	esac
done
