# Agent (TypeScript) notes

The Frida agent that runs inside the target process. `node scripts/build.js <android|ios>` compiles it with `frida-compile` into `dist/agent-<platform>.js`, once per platform. It copies `src/<platform>` into `src/build-<platform>/`, which imports `src/shared` and `src/FrookyAgent.ts` through `../`. The build of one platform never includes the code of the other.

## Layout

Where each part of a hook kind is, and what the folders hold, is in [Source Layout](../../docs/under-the-hood/README.md#source-layout), and which file to change for a decoder in [Where to Change Something](../../docs/under-the-hood/decoders.md#where-to-change-something). Also:

- **What frooky knows about the C types and functions of a platform** is in the folder of this platform (`android/native/decoders/`, `ios/native/decoders/`), not in `src/shared/native/`.
- **`platform.ts`** in `src/android/` and `src/ios/` wires the `PlatformSpec`: readiness, stack trace and hook kinds. iOS has no `targetReady`, so `typeLookup.ts` looks classes and types up again once `LoadedClasses` says that the classes of a new module are registered.
- **`src/FrookyAgent.ts`** wires normalization, managers and the event sender together from the platform's `HookKindDefinition[]` (`src/shared/hook/hookKind.ts`). Fingerprints and `ConfigDiff.toResolve` are keyed by `HookKind`.
- **`src/` is the agent, `scripts/` is everything else:** `build.js` with its helpers in `build_lib/`, `generateJsonSchema.ts`, the benchmarks, the stability tests and the [probes](scripts/probes/README.md).
- **Swift hooks need `frida-swift-bridge`** (`4.0.0-preview.1`), arm64 only.

## Decisions

Settled with the maintainer. Don't propose the opposite again without a new reason.

### Managers and workarounds

- **The hook managers stay separate.** `JavaHookManager`, `NativeHookManager`, `ObjcHookManager` and `SwiftHookManager` differ for real reasons, and readability comes before the smallest code. Ask before moving code of theirs into shared helpers.
- **All workarounds of a bridge or of the Interceptor are in one file, with their code:** `*BridgeWorkarounds.ts` and `interceptorWorkarounds.ts`. They are the basis of pull requests, so each numbered `Issue N` block is complete: don't split a file by topic or move a workaround next to the code that uses it.
- **A workaround is what only the bridge can really solve.** It patches the bridge, uses its private parts or replaces one of its functions. Code on public interfaces isn't one, e.g. `jni.ts`: use these where there are any.
- **The block of a workaround says what it is for.** A bug has `Symptom`, `Root cause` and `Upstream PR`. Where the bridge works as designed, the title says `no bug`, and the block has `Need` and `Today`. Describe the bridge neutrally, also in the docs: what it wasn't designed for isn't missing.
- **General bugs first:** the list at the top has the bugs of plain Frida scripts by importance, as everybody profits from a pull request, and then those `only relevant for frooky`. Link existing issues and pull requests, and remove what upstream has fixed.
- **What other code needs for its own sake stays out of these files,** e.g. the table lookup of `importedCTypes.ts`. If a workaround and its user import each other, turn off `import/no-cycle` for this import.
- **The bridge parses Swift types and signatures.** frooky has no parser of its own: `parseSwiftType()` (`swiftTypeNames.ts`) and `parseSwiftMethodSignature()` (`swiftMethodDeclaration.ts`) wrap those of `frida-swift-bridge/abi`. Take a part of a type (the type in an Optional, the elements of a tuple) from the parsed type, not from the string with a regex or a bracket counter.

### How values are shown

- **What frooky decodes on its own must not change the flow or the state of the app.** It runs no code of the app (`runsAppCode()` in `javaAppCode.ts`), except the text of an object, see the next rule. Only a hook file may run other code of the app, with `call` or `elements`. Whoever writes a decoder makes sure of it, by the steps in the `add-decoder` skill ("Requirements").
- **An object is shown in the same way in Java, Objective-C and Swift:** by its own text if its class has one (`toString()`, `-description`, `description` or `debugDescription`), also a class of the app. Otherwise by its class and id, e.g. `com.example.Session@75da55a`, as the `toString()` of `java.lang.Object` does. Its fields are only shown if the hook file or a registry says so, as they can be many and take longer to read. No exceptions, also not for a method that returns `this`.
- **An event names the class of an argument or a return value as `objectClass` if it isn't the declared one,** in Java, Objective-C and Swift alike (`isNamedBy()`): a `String` in an `Object`, an `NSString` in an `NSObject *`, an `Int` in an `Any`. A private class counts as its public one, and a type that frooky only guesses isn't shown. It is left out if the value is the text with the class and the id, which the decoder says (`ClassAndIdValue`), never a regex on the text. Inside a decoder and for `originalValue` and nested values, it is a `TypedValue`: only `withObjectClass()` makes it flat.
- **An event names two classes:** `javaClass`, `objcClass` or `swiftType` is the one of the hook file, never the pattern, and `objectClass` the one that the method was called on, also without an object, if it is another one. Only the names are compared: no case of its own for an interface or a protocol. An event never names the class that has the code. Only the `hook` records (`implementingClass`), the statistics and the log do, to tell the hooks of an interface apart.
- **A byte array is shown in the same way in every language,** as text or hex (`byteFormat`): `byte[]`, `jbyteArray`, `NSData`, `Data`, `[UInt8]`, and a C buffer of a known length.
- **An integer is a JSON number, and text only beyond 2^53,** where a number isn't exact (`exactInteger()`).
- **The original value stays recognizable in the JSON.** `null`, `NULL` and `nil` are JSON `null`. What JSON has no form for is text as the language writes it: `"NaN"` and `"Infinity"` in Java, `"nan"` and `"inf"` in C, Objective-C and Swift.
- **A stack trace starts with the caller** of the hooked method or function.
- **frooky is invisible for the app when a method throws, and records as much as it can:** the app gets its own exception, unchanged, and the event has it as `exception`, with the `out` parameters. Never catch or replace it. Frida runs neither `onLeave` nor the `finally` of a callback that an exception unwinds, so put code that must still run then into `unwoundCalls.ts`.
- **One id per object.** `objectId` identifies an object as its platform does: `System.identityHashCode()` in Java, never `hashCode()`, which can be equal for two objects, and the address in Objective-C and Swift. Native events have none. The `objectId` of a value (`objectId: true`, a setting next to any decoder) is the identical text as the one of the events about that object, so that a tool compares them with `==`: no class name or prefix. Only the setting adds it.

### Registries and rules

- **One order for every language, without exceptions:** the `decoder` of the value, `types` of the hook file, the known types (the registry), and the rules of the language. `BaseDecoderResolver` is the only place that decides this. A decoder that doesn't fit or fails is left out with a warning, and the next level decides.
- **A registry per platform and language says how its values are shown:** `javaRegistry.ts`, `androidNativeRegistry.ts`, `iosNativeRegistry.ts`, `objcRegistry.ts` and `swiftRegistry.ts`. A new class, type or function is an entry there, or in the generated table that it includes, and changes no other code. Every type that frooky knows by name has one entry, common or not, in the form of `types` and, if a decoder needs them, with the functions that read a value: `{ decoder: "elements", map: mapEntries }`.
- **Each registry is complete for its platform,** and `src/shared/` has no data of a platform: what Android and iOS both have, e.g. the type names of POSIX, is in both.
- **Everything else is a rule of the language,** in `<language>DecodingRules.ts`, in the same form. A rule goes by what a type is (a primitive, an array, a pointer, a struct, a class of the app), not by its name.
- **The keys of a map are names:** nothing in the hook file changes them. **`NSData` and `Foundation.Data`** are two types.
- **Values are decoded by data first, by code second.** Only a value that needs code has a decoder of its own (`javaCursorDecoder.ts`, `nativeFdDecoder.ts`).
- **Every decoder is a class with `decode(value, settings)`** that extends `BaseDecoder` or the one of its language. `value` is the raw value of Frida, without a wrapper. There is no second way, and it is one file with its `static types`, which the build finds by name.
- **Decoders are named** (a hook file can choose them: `hex`) **or internal** (only registries and rules can: `primitive`, `CursorDecoder`).
- **A `ValueConverter` only reads,** up to a limit, and says if there is more. The decoder checks its settings and writes the `...`.
- **A decoder decodes, an event shows:** use these words everywhere.
- **No constant, offset or layout of a system is written by hand.** They come from the headers, per architecture ([Generated SDK Tables](../../scripts/AGENTS.md#generated-sdk-tables)).
- **A struct is data, not a decoder.** The shared decoder `fields` shows every struct, from `types` in a hook file or the generated tables: don't write a class for one that its fields describe. `CTypes` (`nativeTypes.ts`) is the one place that says what a type name stands for: the hook file first, then the registry of the platform, then the types of C itself.
- **What is only true for one language belongs to that language.** `src/shared/decoders/` knows no language: each one extends `BaseDecoderResolver` and says e.g. which types a value has, its members or its bytes. Don't add an `if` for a language there: add a method that the language overrides, or a decoder to the table of the language.
- **As few layers as possible.** A base class with one subclass per language is the pattern of frooky (`BaseEvent`, `HookManager`, `BaseDecoderResolver`). Don't put an interface, a wrapper or a factory between them, and don't pass a function through several files to get around an import.

### Hook files and output

- **`set` stays slim.** Overwriting arguments and return values isn't frooky's main feature (`docs/design-goals.md`, "Complex instrumentation"). It builds only what YAML has a form for, and logs a warning for everything else, leaving the call unchanged. Don't add a conversion for a single class (`NSURL`, `Uri`): point to a `-l` script.
- **A hook records every call that runs the method of the named class,** its own or the closest inherited one. An interface, protocol or abstract class stands for all types below it, any other only with `includeSubclasses`. On iOS, a class with its own `alloc` is abstract: no list of names. No default filter.
- **The output links every record to its hook file,** see `docs/output.md`. `hookFiles` of a call is always an array of `metadata.id`, or of the path as given if the file has none.
- **Hooks that record a call with the same content share one record:** merging goes by content, never by "same declaration".
- **There is no `callId`,** no id on a single hook and no flag to turn the records on: `--minimal` leaves them out.
- **frooky passes `metadata` on and never acts on it.** Its fields are fixed and optional, own fields go into `custom`, and only `id` and `platform` have an effect. No rating, finding or severity logic in frooky (`docs/design-goals.md`, "Judging the events").
- **What a hook file names is looked up on the host,** which replaces it before the agent gets the file (e.g. `enum` by the constants of `frooky/ios-enums.json`), so the agent stays small. Only what the running app knows stays in the agent, e.g. the functions a wildcard matches.

## Things that bite

- **Input, normalized and output types.** `src/shared/input/` describes the shorthands and partial settings of hook files and generates their schema. The `normalize*` functions turn each hook into a declaration with complete settings (`src/shared/hook/hookDeclaration.ts`), and internal code only ever sees these: never reuse a normalized type in an input type (`change-hook-schema` skill). `src/shared/output/frookyOutput.ts` describes the output records and generates their schemas.
- **Imports follow the platform split.** oxlint rejects an import from `src/shared` or `FrookyAgent.ts` into `src/android` or `src/ios`, one from `src/shared/decoders` into `src/shared/native`, an import between the two platforms, and import cycles.
- **Settings are merged, not replaced.** The closest level wins, see `docs/hook-files.md#settings-precedence`, `FrookyAgent.ts` and `input/input*HookCollection.ts`.
- **Hot paths.** Hooks and decoders run on every call: avoid Frida↔Java round-trips, and respect `maxDepth` and `maxItems`.
- **Caches.** Create what hooks and decoders need again once, with `src/shared/cache.ts`: `lazy()` for one value that is expensive or can't exist yet when the script loads (otherwise a constant), `cached()` for one per key, `cachedByObject()` for one that goes away with its object. Use a `Map` or `let` of its own only if none of them fits. Set `maxEntries` if an app can have any number of keys, clear what belongs to an address when its library is unloaded, and never keep for good that a class is missing: it can load later.
- **C code is compiled with `compileCModule()`** (`src/shared/gum/cModule.ts`), never with `new CModule()`, which ends the app on an iPhone without a jailbreak instead of throwing. Code that adds a CModule also needs:
  - `/* c */` in front of its source, e.g. ``const SOURCE = /* c */ `...` ``, so that the recommended extension of VS Code shows it in the colors of C
  - its replacement in JS for that device, with tests of both (the `inJs` loop of `selfTermination.test.ts`)
  - a row in "Compiled C Code" of `docs/under-the-hood/runtime.md`
  - if a user notices the difference, a row in "Features That Work Differently" of `docs/ios.md`
- **Tests run in a live process,** inside the target app on a device, so `Java.use` works in them. Shared tests run on Android and iOS, those of native hooks too, so keep them platform-independent. Read [Writing Tests With frida-test](../../docs/develop.md#writing-tests-with-frida-test) before you write one.
- `node_modules` in the devcontainer is a Docker volume. If dependencies look wrong, run `npm ci` rather than deleting the folder.
