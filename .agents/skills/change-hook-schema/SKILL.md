---
name: change-hook-schema
description: Use when adding, renaming or removing a field or shorthand of the frooky hook-file (YAML) format, meaning metadata, settings, hook declarations of any kind, params and returns. Covers the JSON schema, the validation on the host, docs and examples.
---

# Change the hook-file format

The format is frooky's public API. A change is complete when the types, the schemas, the host, the docs, the examples and the skill for users all fit together.

## Design rules

A hook file should be clear without the docs: clarity comes before covering every edge case. Check a proposal against these rules first:

- **A hook is a name plus an optional signature,** in the same way for all four kinds.
- **Short and long form have the same values in the same order.** The long form names them (`method`, `symbol`, `type`, `name`, `params`, `returns`, `settings`), the short form leaves the keys out, and a last `{…}` is always the settings: `[SSL_write, {…}]`, `[int, fd, {…}]`.
- **Settings are defaults,** have the same names everywhere, and [the closest level wins](../../../docs/hook-files.md#settings-precedence). One in a place where it can't work is rejected with a message that says where it belongs.
- **A value describes itself:** nothing is inherited into its `decoder`.
- **One form for one thing:** a parameter, a field of a struct, a field in `fields`, a method in `call` and an entry of `types` are written alike: what it is, its name, and `{ settings }` at the end.
- **Names have only letters and digits,** also those of decoders, sets of constants and keys of `decoder: { ... }`: a `/` is reserved (`add-decoder` skill, "A Name for `decoder:`").
- **frooky checks whether a file is well-formed, not whether it makes sense.** A common mistake gets a hint with the right form (`frooky/runner/hook_file_hints.py`), not new syntax.
- **`set` stays slim, and what a hook file names is looked up on the host:** "Decisions" in `frooky/agent/AGENTS.md`.

## 1. Edit the source types

They are the only schema written by hand, in `frooky/agent/src/shared/`:

- `input/frookyConfig.ts`: top level (`schemaVersion`, `metadata`, `settings`, `types`, `hookCollections`)
- `frookyMetadata.ts`: fields of `metadata`
- `input/inputSettings.ts`: settings, `decoder` and hook shorthands as in YAML. Normalized: `frookySettings.ts`, with defaults in `defaultValues.ts`
- `input/inputTypes.ts`, `inputStructTypes.ts`: `types`
- `input/input<Java|Native|Objc|Swift>HookCollection.ts`: hook declarations. `inputJavaNames.ts`: names of Java types and classes, conditions of `callerFilter`
- `input/inputDecodableTypes.ts`: shorthands of params and returns. Normalized: `decoders/framework/decodable.ts`

Rules:

- **Never use a normalized type in an input type** (`HookSettings`, `DecoderSettings`, `Param`, `RetType`), or the schema requires fields that hook files leave out. Input types allow shorthands and partial settings (`InputSettings`, `InputParamSettings`).
- **Every new shorthand needs a branch in the `normalize*` function of the same file,** with a case in the `*.test.ts` next to it. Internal code only sees the normalized form of `hook/hookDeclaration.ts`, which also gets a new field of a declaration.
- **`@asType integer`** in the JSDoc comment of an integer makes the schema say `"type": "integer"`.

## 2. Regenerate the schema

`npm run build:jsonSchema` in `frooky/agent`. `scripts/generateJsonSchema.ts` generates it from `InputFrookyConfig`, turns unions of string literals into `enum`s, and rejects unknown properties.

## 3. Runtime

- **Validation:** `frooky/runner/config.py` checks a hook file with the schema before it connects. Put a constraint of a platform or type into the input types or `generateJsonSchema.ts`. Python only checks what a schema can't say, e.g. repeated keys, aliases, sizes and the names of Apple's enums.
- **Values that the host replaces:** `frooky/runner/sdk_enums.py` (Apple's enums) and `set_values.py` (large integers of `set` and of constants) walk through the whole file. A new or renamed place for a decoder or a value goes into them and into their copies for the standalone build, `sdkEnums.js` and `setIntegers.js` in `frooky/agent/scripts/build_lib/`. `test_sdk_enums.py` and `test_set_values.py` compare the two.
- **Agent:** `FrookyAgent.ts`, `shared/hook/hookKind.ts`, and `<kind>HookKind.ts` with the manager in `hook/` of each kind. Blocked methods and checks are in `javaBlockedMethods.ts` and `nativeHookChecks.ts`.
- **If the events change:** `src/shared/output/frookyOutput.ts`, the event types in `src/shared/event/`, the pretty printer `frooky/pp_hook_event.py` and `docs/output.md`. Then regenerate the schemas again.

## 4. Docs and examples

- **The page of the topic** (`write-docs` skill, "Where a topic belongs"), and the README if the top level changed.
- **`docs/examples/`:** add or change an example, for a setting also in `06_settings_precedence/` of each kind. Take the `# Expected` events from a run.
- **The skill for users, `skills/frooky/`:** the table and rules of `SKILL.md`, and the reference file of the hook kind or `references/settings.md`.
- **After a rename,** search for the old name in `docs/`, `skills/`, `README.md`, `tests/` and `frooky/`: it tends to survive in text and YAML.

`tests/host/unit/test_docs.py` fails if a setting, decoder, condition or `metadata` field is missing in the tables of the docs or of the skill for users.

## 5. Verify

Build the agent, then run `format_and_lint.py`, the host unit tests (which validate all examples) and the agent tests ("Testing Guide" in `AGENTS.md`). Test the field with an agent test next to the code that reads it. An integration test is only for what needs the host, the agent and an app together, e.g. timing while the app starts.
