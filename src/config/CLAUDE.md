# config

The `./config` part: settings from `config.json`, then the environment, as one zod object schema defines them. See `../../CLAUDE.md` for the package's rules on parts and tests.

## Scope

Everything under `src/config/`. No nested maps.

## File tree

Use this tree as a map — scan it to find the parts your task touches, then go straight there.

<!-- BEGIN FILE TREE -->
```
config.ts            Public file: loadConfig (precedence, failures, two parses), duration, FILE_NAME, MAX_FILE_SIZE
fields.ts            fieldsOf: zod schema walk to keys, variable names, kinds, secret and duration marks; TypeError
file.ts              readFile: 1 MiB cap, JSON object, unknown and dotted keys, values as variable text
decode.ts            decode: one text decoder for both sources (number, Go's booleans, lists, k:v maps); kindName
duration.ts          parseDuration and formatDuration: Go's duration text and milliseconds
settings.ts          registerSettings: the doctor section settings, values and sources, secrets set or unset
config.cases.ts      Go's config_test: precedence matrix, prefixes, every failure, secret values in no failure
settings.cases.ts    Go's doctor_test: items and sources, secret groups, failed loads, durations, replacement
fields.cases.ts      Fields of a schema, schemas that throw a TypeError
duration.cases.ts    Parse table, refused text, Go's printed form
```
<!-- END FILE TREE -->
