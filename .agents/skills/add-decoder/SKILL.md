---
name: add-decoder
description: Use when adding or changing a frooky value decoder, meaning how a Java object (e.g. an Android class like Intent or Bundle, a Java interface like Map), a native type, an Objective-C object or a Swift value is turned into structured output in hook events. Also for adding a named custom decoder selectable via `decoder:` in hook files.
---

# Adding a decoder

All decoders extend `Decoder<T>` from `frooky/agent/src/shared/decoders/baseDecoder.ts`. They get a `Decodable` (`type`, `name`, `settings`, optional `declaringClass`) and implement `decode(value): DecodedValue`.

Every decoder sets `readonly decoderName = "<ClassName>"` (required; log messages use it because release builds minify class names) and, if the name alone doesn't say what it does, a one-sentence `readonly description`.

First decide which kind you need:

| Kind                       | Chosen when                                                                               | Register in                                                                                                                                                                    |
| -------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Java class decoder**     | The runtime class of a value, or its nearest superclass, is a specific class              | `classDecoderRegistry` in `frooky/agent/src/android/java/decoders/javaReferenceTypeDecoder.ts`                                                                                 |
| **Java interface decoder** | The runtime class implements an interface (e.g. `java.util.Map`) and has no class decoder | `interfaceDecoderRegistry` in the same file (ordered, see below)                                                                                                               |
| **Named custom decoder**   | The user opts in with `decoder: <name>` in the hook file                                  | The name in `JavaDecoderName` / `NativeDecoderName` in `frooky/agent/src/shared/frookySettings.ts`, then the registry in `javaDecoderResolver.ts` / `nativeDecoderResolver.ts` |
| **Native decoder**         | Native parameter or return types                                                          | `frooky/agent/src/native/decoders/nativeDecoderResolver.ts` / `nativeFridaType.ts`                                                                                             |

The decoders that frooky picks by the type of a value are the entries of these tables, and `registerJavaClassDecoder()`, `registerJavaInterfaceDecoder()`, `registerObjcClassDecoder()` and `registerSwiftTypeDecoder()` add to them at runtime ("Decisions" in `frooky/agent/AGENTS.md`): a built-in decoder is an entry, not a call.

Primitives, `java.lang.String`, `void` and arrays are handled by `JavaPrimitiveDecoder` and `JavaArrayDecoder` before the registries are consulted.

The resolution order is documented in `docs/decoders-java.md` ("How frooky Picks a Decoder"): `decoder:` from the settings, then a class decoder of the runtime class or a superclass, then the most specific implemented interface, then `toString()`. The interface registry is an ordered list: among unrelated interfaces the earlier entry wins, so place a new interface decoder by how much its output tells about the value. An interface that extends a registered one (e.g. `java.util.Collection` under `java.lang.Iterable`) wins over it regardless of the order. A class decoder is also used for subclasses: if it reflects getters, pass the registered class to `JavaGetterDecoder` or `decodeGetterValues()` (see `JavaIntentDecoder`), otherwise only the subclass's own getters are called.

## Java class and interface decoders

If the public `get*()`/`is*()` methods of a class already give the output you want, don't write a decoder: add the class to `GETTER_DECODED_CLASSES` in `javaReferenceTypeDecoder.ts` and to its list in `docs/decoders-java.md`. Read the source of its getters first: they must only return the object's state (no I/O, binder call or lazy initialization) and not lead to large or cyclic object graphs. If `toString()` already describes the value, leave the class out.

Otherwise:

1. Put the file into `frooky/agent/src/android/java/decoders/`, named by the class: `<SimpleName>Decoder.ts`, e.g. `javaBundleDecoder.ts`, `javaMapDecoder.ts`. The folder is flat, as the decoders of the other kinds are. If another class has the same simple name, add what tells them apart (`javaAndroidXCryptoObjectDecoder.ts`).
2. Model the implementation on an existing one. `javaBundleDecoder.ts` shows the performance patterns to follow:
   - Cache `Java.use(...)` wrappers and reflective lookups at module level (`useJavaClass()` in `javaValues.ts`). `decode()` runs on every hooked call inside the target app.
   - For an object with fixed fields, return a plain object built with `decodeFields()` from `javaValues.ts`, which turns a getter that throws into `null` (see `javaCipherDecoder.ts`). For byte arrays use `javaBytesToHex()`, for fingerprints `javaBytesSha256()`. For a decoder based on getters, call `decodeGetterValues()` with `GetterOptions` (class to reflect, prefixes, inherited getters, `byte[]` as hex), as `java/security/spec/javaSpecDecoder.ts` does.
   - Cast the value to the class or interface that declares the methods you call, with `borrowAs()` in `javaValues.ts`. `Java.cast()` creates a global reference, whose later deletion makes the app's threads wait. Use it only for a value that outlives the call. The wrapper can be typed as a supertype, and a wrapper only has the overloads its class declares (e.g. `ByteBuffer` has `position(int)`, but `position()` is on `Buffer`), and an interface wrapper lacks the methods of its superinterfaces.
   - Never change the state of the object: no calls that consume (`Iterator`, `Enumeration`, `InputStream`), move a position, or initialize something lazily (`Cipher.getProvider()` chooses a provider, see `cryptoEngines.ts`). Read private fields instead where needed.
   - Don't subclass `JavaGetterDecoder` or reference it at module level: it imports the resolver, which imports the class registry, which would import your decoder (an import cycle). Call `decodeGetterValues()` from a `RecursiveDecoder` instead.
   - Decode nested values by delegating to `JavaDecoderResolver.resolveDecoder(...)` or `JavaReferenceTypeDecoder`, passing `this.settings` along. Don't reimplement primitive or array handling.
   - Respect `settings.maxItems` for elements (append `"[truncated at N]"`) and `settings.maxLength` for text and bytes (append `...`, see `truncateString()` and `formatJavaBytes()`).
   - If the value contains other values (elements, entries, properties), extend `RecursiveDecoder` from `frooky/agent/src/shared/decoders/recursiveDecoder.ts` instead of `Decoder`. It enforces `settings.maxDepth`; implement `decodeRecursive(value, childSettings)` and decode the nested values with `childSettings`.
   - Handle `null` and falsy values (`0`, `false`) explicitly, so they aren't treated as absent.
   - Return `long` values as decimal strings to avoid precision loss.
3. Register the decoder with its fully qualified class name. Inner classes use `$`, e.g. `android.content.ClipData$Item`.
4. Add `<SimpleName>Decoder.test.ts` next to the decoder. Build real objects with `Java.use(...).$new()` (tests run inside a live Android process) and assert on the exact `DecodedValue`. Cover empty, null, truncation and nested cases.

## Named custom decoders

Same implementation rules as above. The names are part of the hook-file format:

1. Add the name, of letters and digits only (a name with a `/` is reserved, see "Rules" in `AGENTS.md`), to `JavaDecoderName` or `NativeDecoderName` (a native preset: `NativeBitmaskPresetName` / `NativeConstantsPresetName`) in `frooky/agent/src/shared/frookySettings.ts`.
2. Add the entry to the registry, `getCustomDecoderRegistry()` in `javaDecoderResolver.ts` or `CUSTOM_DECODER_REGISTRY` in `nativeDecoderResolver.ts`. Both are typed `Record<...DecoderName, ...>`, so the build fails until name and entry match.
3. Regenerate the JSON schema (`npm run build:jsonSchema`); it offers the name for autocompletion and host validation in hooks of that platform.
4. **Update the list of registered decoders**: the "Built-in Decoders" table in `docs/decoders.md`, and give the decoder a chapter: under "Shared Decoders" in `docs/decoders.md` if both platforms have it, else under "Java-Only Decoders" in `docs/decoders-java.md` or in `docs/decoders-native.md` (see the `write-docs` skill).

If the decoder needs other values, it receives the parameter's `slice` in the `args` parameter of `decode` (`{ length, offset }`, read with `countArg()` or `sliceBounds()` from `shared/decoders/decoderArgs.ts`). List those it accepts in its `sliceRoles` (none by default, then frooky skips a hook that sets a `slice`) and in the "`slice` of ... Decoders" tables of `docs/decoders.md`.

If the decoder has options of its own, they follow its name in the hook file, e.g. `decoder: { constant: { ... } }`. Add them to `InputDecoder` and `normalizeDecoder()` in `frooky/agent/src/shared/inputParsing/inputSettings.ts`, and to `DecoderOptions` in `frooky/agent/src/shared/frookySettings.ts`, from which the decoder reads them as `settings.decoderOptions` (a hook-file change, see the `change-hook-schema` skill).

## Native decoders

Type parsing lives in `nativeFridaType.ts`. Named native decoders (`decoder: fd`, `bitmask`, ...) are factories in `CUSTOM_DECODER_REGISTRY` in `nativeDecoderResolver.ts`, named by `NativeDecoderName` (see above); the constants of a preset are generated from the headers: add a preset or a constant to `scripts/native_functions/system_constants.yaml` and run the two `generate_*_sdk_tables.py` scripts ("Rules" in `AGENTS.md`). Values are handled by `NativeValueDecoder` (fundamental types) or `NativeReferenceDecoder` (pointers), with `NativeFallbackDecoder` for anything else. A struct needs no decoder: `NativeStructDecoder` decodes it from its fields, so a struct of the C library is an entry in `scripts/native_functions/structs.yaml` (then run the two scripts), and a struct of an app is an entry in `types` of the hook file (`docs/decoders-native.md#structs`). Write a decoder only for what fields can't describe, as `sockaddr` with its address families. Extend the parser or the reference decoder there, and test the decoder with cases in the matching `*.test.ts`: agent tests run on a device and cover a single decoder. Add a function to `tests/target-apps/android/value-passing-native` and a test in `tests/host/integration/android/` only if the decoder needs a real app run, e.g. timing while the app starts (see the Testing Guide in `AGENTS.md`).

## Objective-C and Swift decoders

They are flat in `frooky/agent/src/ios/objc/decoders/` and `frooky/agent/src/ios/swift/decoders/`, one decoder per file, named `<kind><Name>Decoder.ts` like the native ones. Their tests need an iOS device or the Simulator (`device-testing` skill).

- **An Objective-C class with rules of its own** (e.g. `NSDate`): add a function under the name of the class to `classDecoders` of `objcObjectDecoder.ts`. It also decodes the subclasses, which are shown under the name of the class. Read its values with `objcMessages` (`objc/objcMessages.ts`), not with `new ObjC.Object()`, which takes ~100 us. Test it in `objcDecoderResolver.test.ts`, and add its row to `docs/decoders-objc.md`.
- **A Swift type whose fields don't show its value** (as `Foundation.Date`): add a function under the name of the type with its module to `typeDecoders` of `swiftValueDecoder.ts`. It returns `undefined` for a value that isn't of its type. A type that bridges to an Objective-C class needs nothing here: it is decoded as that class. Test it in `swiftValueDecoder.test.ts`, and add its row to `docs/decoders-swift.md`.
- **A named decoder** (`decoder: hex`): a class in a file of its own, registered in `OBJECT_DECODERS` of `objcDecoderResolver.ts` or `CUSTOM_DECODERS` of `swiftDecoderResolver.ts` under a name of `ObjcDecoderName` or `SwiftDecoderName`. A Swift one extends `UnwrappedSwiftDecoder`, and `supportsCustomDecoderType()` says which types it takes.

## Finish

1. Build the agent of the platform, one after the other if both: `cd frooky/agent && npm run build:dev:android` for a Java decoder, `npm run build:dev:ios` for an Objective-C or Swift one, and both for a native one.
2. Test on a device (see the `device-testing` skill), in the background while you do step 3: `npm run test:android -- -U` on Android, and `uv run scripts/devices.py test-agent -d <ios-id>` on the iOS Simulator or an iPhone (`npm run test:ios:simulator` on a Mac). A native decoder runs on both. If no device of a platform is available, say that the new tests were not run there.
3. Update the page of the kind if user-visible output changed: `docs/decoders-java.md` (the "Class and Interface Decoders" table), `docs/decoders-native.md`, `docs/decoders-objc.md` or `docs/decoders-swift.md`. Update the "`slice` of ... Decoders" and "Limits of ... Decoders" tables in `docs/decoders.md` if they changed, and `docs/decoders.md` if a setting or a shared decoder (`string`, `base64`, `hex`, `constant`, `bitmask`) behaves differently. If the new decoder is worth showing, add it to the `03_decoders/` examples of its kind in `docs/examples/android/` or `docs/examples/ios/` with its `# Expected` events, which on iOS come from a real run; the decoder itself is tested by its agent test.
