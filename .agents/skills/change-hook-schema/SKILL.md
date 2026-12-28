---
name: change-hook-schema
description: Use when adding, renaming, or removing a field or shorthand in the frooky hook-file (YAML) format, including metadata, settings, Java, native, Objective-C or Swift hook declarations, params and returns. Covers regenerating the JSON schema, updating host validation, and updating docs and examples.
---

# Changing the hook-file format

The hook-file format is frooky's public API. A change is only complete when every item below is updated. Missing one leaves VS Code autocompletion, the docs, or host validation out of sync.

## Design rules of the format

A hook file should be clear by reading it, without the docs: clarity and simplicity come before covering every edge case. Check a proposal against these rules before changing a type:

- **A hook is a name plus an optional signature,** in the same way for all four kinds of hooks.
- **Short and long form have the same values in the same order.** The long form names them (`method`, `symbol`, `type`, `name`, `params`, `returns`, `settings`); the short form leaves the keys out, and a last `{…}` is always the settings: `[SSL_write, {…}]`, `[int, fd, {…}]`.
- **Settings are defaults,** and the closest level wins, see `docs/hook-files.md#settings-precedence`. They have the same names everywhere. A setting in a place where it can't work is rejected with a message that says where it belongs.
- **A value describes itself:** nothing is inherited into its `decoder`.
- **One form for one thing:** a parameter, a field of a struct, a field in `fields` or a method in `call`, and an entry of `types` are written alike: what it is, its name, and `{ settings }` at the end.
- **A name with a `/` is not a named decoder of frooky:** `decoder: acme/jwt` is reserved for decoders that frooky doesn't include (`add-decoder` skill, "A Name for `decoder:`"). Don't give a decoder, a set of constants or a key of `decoder: { ... }` a name with another character than letters and digits.
- **frooky checks whether a file is well-formed, not whether it makes sense.** A common mistake gets a hint with the right form (`frooky/runner/hook_file_hints.py`), not new syntax.
- **`set` stays slim, and what a hook file names is looked up on the host:** see "Decisions" in `frooky/agent/AGENTS.md`.

## 1. Edit the source types (the only hand-written schema)

| What you change                                                                 | File                                                                             |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Top level (`schemaVersion`, `metadata`, `settings`, `types`, `hookCollections`) | `frooky/agent/src/shared/input/frookyConfig.ts`                                  |
| Metadata fields                                                                 | `frooky/agent/src/shared/frookyMetadata.ts`                                      |
| Normalized settings (`DecoderSettings`, `HookSettings`)                         | `frooky/agent/src/shared/frookySettings.ts`, with defaults in `defaultValues.ts` |
| Settings, `decoder` and hook shorthands in YAML                                 | `frooky/agent/src/shared/input/inputSettings.ts`                                 |
| `types`: classes and C type names, and structs                                  | `frooky/agent/src/shared/input/inputTypes.ts`, `inputStructTypes.ts`             |
| Java hook declarations                                                          | `frooky/agent/src/shared/input/inputJavaHookCollection.ts`                       |
| Java type and class names, Java `callerFilter` conditions                       | `frooky/agent/src/shared/input/inputJavaNames.ts`                                |
| Native hook declarations                                                        | `frooky/agent/src/shared/input/inputNativeHookCollection.ts`                     |
| Objective-C hook declarations                                                   | `frooky/agent/src/shared/input/inputObjcHookCollection.ts`                       |
| Swift hook declarations                                                         | `frooky/agent/src/shared/input/inputSwiftHookCollection.ts`                      |
| Params / returns shorthands                                                     | `frooky/agent/src/shared/input/inputDecodableTypes.ts`                           |
| Normalized params and returns (`Decodable`, `Param`, `RetType`, `Direction`)    | `frooky/agent/src/shared/decoders/framework/decodable.ts`                        |

Input types allow shorthands and partial settings (`InputSettings`, `InputParamSettings`). Never use a normalized type (`HookSettings`, `DecoderSettings`, `Param`, `RetType`) in an input type, or the schema requires fields hook files leave out. Every new shorthand needs a matching branch in the `normalize*` function in the same file, so that internal code only ever sees the normalized form in `frooky/agent/src/shared/hook/hookDeclaration.ts`. Add a case to the neighboring `*.test.ts`. A new field of the hook declaration also goes into `hookDeclaration.ts`.

Use `@asType integer` on JSDoc comments of integer `number` fields/types so `ts-json-schema-generator` emits `"type": "integer"`.

## 2. Regenerate the JSON schema (never hand-edit the outputs)

```bash
cd frooky/agent
npm run build:jsonSchema   # -> docs/schema/*.schema.json and frooky/frooky-config.schema.json
```

`frooky/agent/scripts/generateJsonSchema.ts` generates the JSON schema directly from `InputFrookyConfig` (whose collection and parameter types parameterize the allowed `decoder` names and constants per hook kind), flattens nested string-literal unions into `enum`s, and rejects unknown properties (`additionalProperties: false`).

## 3. Wire up runtime behavior

- Host validation: `frooky/runner/config.py` validates hook files against the generated `frooky/frooky-config.schema.json` before connecting to the device. Put platform/type constraints in the TS input types or `frooky/agent/scripts/generateJsonSchema.ts`: Python only checks what a schema can't say, e.g. repeated keys, aliases, the size and the names of Apple's enums. If the schema's error for a common mistake doesn't say what to write instead, add a hint to `frooky/runner/hook_file_hints.py`.
- Values that the host replaces in a hook file: `frooky/runner/sdk_enums.py` (Apple's enums) and `set_values.py` (large integers of `set` and of constants) walk through the whole file. A new or renamed place for a decoder or a value goes into them and into their copies for the standalone build, `sdkEnums.js` and `setIntegers.js` in `frooky/agent/scripts/build_lib/`, with a case in `tests/host/unit/runner/test_sdk_enums.py` or `test_set_values.py`, which compare the two.
- Settings & normalization: `frooky/agent/src/FrookyAgent.ts`, `frooky/agent/src/shared/hook/hookKind.ts` and `frooky/agent/src/shared/input/input*HookCollection.ts`.
- Java: `frooky/agent/src/android/java/javaHookKind.ts`, `frooky/agent/src/android/java/hook/javaBlockedMethods.ts` and `javaHookManager.ts`.
- Native: `frooky/agent/src/shared/native/nativeHookKind.ts`, `frooky/agent/src/shared/native/hook/nativeHookChecks.ts` and `nativeHookManager.ts`.
- Objective-C and Swift: `frooky/agent/src/ios/objc/objcHookKind.ts` and `frooky/agent/src/ios/swift/swiftHookKind.ts`, and the hook managers in their `hook/` folders.
- If the change affects emitted events, update `src/shared/output/frookyOutput.ts`, the event types in `src/shared/event/`, the host's pretty printer `frooky/pp_hook_event.py`, and `docs/output.md`, and run `npm run build:jsonSchema`.

## 4. Docs and examples

- The reference page for the area you changed. Follow the `write-docs` skill.

  | Area                                                                                                          | Page                                                   |
  | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
  | File structure, parameters, return values, and "All Settings" with defaults and where each setting can be set | `docs/hook-files.md`                                   |
  | What one kind of hook can match                                                                               | `docs/<java\|native\|objc\|swift>-hook-declaration.md` |
  | Named decoders                                                                                                | `docs/decoders/named-decoders.md`                      |
  | Decoder settings                                                                                              | `docs/decoders/settings.md`                            |
  | Decoders of one kind of hook                                                                                  | `docs/decoders/<java\|native\|objc\|swift>.md`         |
  | Filters                                                                                                       | `docs/event-filters.md`                                |
  | Stack traces                                                                                                  | `docs/stack-traces.md`                                 |
  | `set`                                                                                                         | `docs/set-values.md`                                   |
  | Early hooking                                                                                                 | `docs/hook-installation-timing.md`                     |

- The README's "Structured Input / Output" section, if the top-level shape changed.
- `docs/examples/`: add or adjust an example with a `# Docs:` link to the upstream API. For settings, also update `docs/examples/android/{java,native}/06_settings_precedence/` (and `docs/examples/ios/{objc,swift}/06_settings_precedence/` when applicable). Keep the `# Expected` comments true: check all changed examples in one run per app (`device-testing` skill, "Run many hook files at once"). The host unit tests check that every example is a valid hook file; if `tests/host/integration/android/test_examples.py` runs the example, update its expectations too.
- The skill for users, `skills/frooky/`: the table and rules of `SKILL.md`, and the reference file of the hook kind or `references/settings.md`. Users install it, so it must describe the format as it is.
- `tests/host/unit/test_docs.py` fails if a setting, decoder, condition or `metadata` field of the schema is missing in the tables of `docs/` or of the skill for users.
- On a rename, grep for the old name across `docs/`, `skills/`, `README.md`, `tests/` and `frooky/`. Old names tend to survive in prose and example YAML.

## 5. Verify

After step 2 and the build, run `scripts/format_and_lint.py`, the host unit tests and the agent tests on all devices at the same time (see "Run in Parallel, Don't Block" in `AGENTS.md`).

```bash
(cd frooky/agent && npm run build:dev:android)              # still compiles
uv run scripts/format_and_lint.py                           # after the build: schemas up to date, types, formatting
uv run pytest tests/host/unit                             # the host unit tests, which validate all docs/examples/*.yaml
```

If a device is available, run the agent tests (see the `device-testing` skill). Test the new field with agent tests next to the input parser, hook kind or decoder that reads it. Add an integration test in `tests/host/integration/android/` only if the field needs the host, the agent and a real app together, e.g. timing while the app starts (see the Testing Guide in `AGENTS.md`).
