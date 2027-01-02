---
name: add-decoder
description: Use when adding or changing how frooky decodes a value, meaning how a Java object (e.g. `Intent`, `Map`), a C type, an Objective-C object or a Swift value is shown in the events. Also for a named decoder that hook files choose with `decoder:`.
---

# Add a decoder

Read these first, as this skill doesn't repeat them:

- [How frooky Chooses a Decoder](../../../docs/decoders/README.md#how-frooky-chooses-a-decoder)
- [Where to Change Something](../../../docs/under-the-hood/decoders.md#where-to-change-something) (which file to edit), [Registries](../../../docs/under-the-hood/decoders.md#registries) and [Decoder Code](../../../docs/under-the-hood/decoders.md#decoder-code) (the helper functions, and what happens if `decode()` returns `undefined` or throws)
- [Writing a Decoder](../../../docs/develop.md#writing-a-decoder): the steps, with a complete example

**Make the smallest change that gives the output you want,** and look at the output without one first: most classes need nothing, as an object is shown by its own text or its class and id. Most others need an entry in a registry, no code. A class of an app or a library never goes into frooky, but into `types` of a hook file.

## Requirements

Every decoder meets all of these, also one that is only an entry in a registry:

1. **It doesn't change the app:** neither its control flow nor the state of its objects, see [below](#no-change-of-the-app).
2. **It never crashes or blocks the app.** It waits for no lock and no other thread, e.g. the main thread. On iOS, check a pointer with `hasClass()` (`helpers/objcClassInfo.ts`) before using it as an object: a wrong one can end the app instead of throwing.
3. **It is fast,** as it runs on every call, on the thread of the app. Look up classes, methods and constants once per type, and go to Java or Objective-C as rarely as possible.
4. **It applies all decoder settings:** `maxItems`, `maxLength`, `maxBytesRead`, `maxDepth`, `byteFormat`, `slice` for a value with parts, and `types` for nested values. Stop reading at the limit, instead of reading everything and cutting the result.
5. **The event says what is missing:** `...` after a cut text, `"[truncated at N]"` after the last element, or a text such as `"[not read yet]"`.
6. **It throws if it can't decode a value,** and never returns a guess or a text such as "error". frooky then logs one warning and uses the next decoder.
7. **It keeps nothing about a value,** as several threads can run `decode()` at the same time. A field only caches what is right for every value of the type. Don't set `isShared` for a value that has others in it.
8. **It keeps nothing alive:** it frees the JNI references that it creates, and keeps no object of the app after the call.
9. **It shows a value like every other language does:** "How values are shown" in `frooky/agent/AGENTS.md`.
10. **What is only true for one language is in the code of this language.** If `src/shared/decoders/` would need an `if` for a language, add a method that the language overrides.
11. **It is tested against real objects,** see [Tests](#tests).

### No change of the app

On its own, frooky runs no code of the app except its `toString()` or `description`. [What Is a Decoder?](../../../docs/decoders/README.md#what-is-a-decoder) tells this to users: keep it true.

- **Read a field** where there is one.
- **`call` in a registry** only names methods of the platform that return what the object holds. Not allowed are I/O and calls of another process, a lazy initialization (`Cipher.getProvider()`), a mark on the object (`Intent.getExtras()`), a moved position (`ByteBuffer.get()`), and a wait for a lock that another thread can hold while it waits for the main thread (`WebSettings.getJavaScriptEnabled()`).
- **Check every method that a `call` names** in the source of the oldest and the newest Android version that frooky supports. For iOS, the documentation has to say that it is a plain property.
- **Name the methods one by one.** A pattern such as `"get*"` is only for a class that is nothing but data, e.g. a `KeySpec`, as a new version of Android can add a method.
- **Never call a method that the app can have replaced** in a subclass. In Java, `withoutAppCode()` ensures that. In Objective-C and Swift, a decoder names what runs on the object in `static calls`, also what the platform sends to it itself (`objcTextInputDecoder.ts`), and `runsAppCode()` checks these methods. A plain `call` in these registries has no such check.
- **Where a call would change something, write a decoder in code** that reads the fields behind it, works on a copy or restores the state (`javaCursorDecoder.ts`, `javaByteBufferDecoder.ts`).

### Tests

They are next to the code (`*.test.ts`) and run inside an app on the device. Create real objects as an app does, e.g. with `Java.use("java.nio.ByteBuffer").wrap(...)`, never a mock or a plain JavaScript object (`javaByteBufferDecoder.test.ts`). Test:

- **the exact output,** with `toEqual()`
- **the object after decoding:** its state is the same, e.g. the position of a buffer
- **the settings:** a small `maxItems`, `maxLength` or `maxDepth` takes effect, and the event says so
- **special values:** an empty one, `null` inside it, and one that can't be decoded

**Run iOS code that reads memory or objects on an iPhone too:** it can end the app there although all tests pass in the Simulator.

## An entry in a registry

It has the form of `types` in a hook file: try it there first, with a real app. It also applies to subclasses and implementations.

- **Prefer `fields` to `call`,** as reading a field has no effect. Fields of Android's classes keep their names over many versions, but check that in the source.
- **Name what matters,** with a readable name (`["mExtras", "extras"]`), instead of showing all of a class with many members.
- **`decoder: "fields"`** if the text leaves out what matters, changes the object or asks another process, **`"string"`** if an entry for a superclass shows something else but the text says it better, and **`"reference"`** (the class and the id) if its `toString()` fails or waits for a lock, e.g. of an `Executor`.
- **For a subclass that the app has written,** only `fields` and `reference` of an entry apply, as they run no code of it (`withoutAppCode()` in `baseDecoderResolver.ts`).
- **A new kind of list, map, text or number** needs a function in its entry, e.g. `{ decoder: "elements", map: mapEntries }`, from `helpers/<language>Values.ts`. Read Objective-C objects with `objcMessages` (`objc/objcBridgeWorkarounds.ts`), not with the much slower `new ObjC.Object()`.
- **The key in Swift** is the type with its module, without generic arguments. A Swift type that is a class in Objective-C too needs no entry: it is shown by the text of that class.
- **The name of a basic C type** is only for one with the same size and sign on every architecture of the platform.
- **A struct of the C library** is an entry in `known-c-apis/structs.yaml`. **Constants of a system call** are one in `system_constants.yaml`, with their name in `NativeBitmaskPresetName` or `NativeConstantsPresetName` (`frookySettings.ts`). Then run both generators (`scripts/AGENTS.md`).
- **Test** a real object and its exact output: `javaRegistry.test.ts`, which also checks that the class and its members exist, `objcDecoderResolver.test.ts`, `swiftDecodingRules.test.ts` or `swiftDecoderResolver.test.ts`.

The pages of the languages only have a few examples of known types: a new entry needs no row there.

## A decoder with code

One file with one class, directly in `decoders/` of its language. Code that only reads or parses for it goes into `decoders/helpers/`. An entry of a registry can also use a class for one field: `["getTime", { decoder: IsoDateDecoder }]`.

- **`decodeAs()` and `decodeInner()`** for what the event shows as it is: they apply the limits, `NULL` and `types` of the hook file.
- **`toText()`, `toBytes()` and `toList()`** for what the decoder works with: they stop at the limit and say if there is more. Never compute with a part of a value without checking that. For all of it, raise `maxLength` to `maxBytesRead`, or use `allBytes()` (`valueConverter.ts`).
- **`callMethods()` and `toList()` can run code of the app** on a nested value, which frooky doesn't check: only use them where its class can't be one of the app.
- **Check in the constructor what the hook file says,** e.g. a `slice` that the decoder can't use, and in `decode()` what a call says. Look up there or at module level what stays the same.
- **`returnsEventValue = true`** if everything in the result is decoded already. Leave it out in doubt.
- **A Java method with arguments:** a `JavaMethod` (`jni.ts`) on `handleOf(object)`, as in `javaCursorDecoder.ts`. `JavaMethod` and `JavaField` are 3 to 10 times as fast as a wrapper, but only find classes of the platform.
- **C:** read other memory with `helpers/nativeMemory.ts`. An address that can't be read throws, which is fine.
- **Import as little as possible from frooky,** so that decoders from outside of it stay possible.

**[For all languages](../../../docs/under-the-hood/decoders.md#a-decoder-for-all-languages),** it is in `src/shared/decoders/` with a `static decoderName`, and one for values of C in `src/shared/native/decoders/`, where it extends `NativeDecoder`:

- **Read with `this.converter`,** never by the type. `fits()` says what the decoder needs.
- **Nested values:** create a `ListDecoder` or a `MapDecoder` (`elementsDecoder.ts`), or use `this.innerValues.decode()`. They respect `types`, `maxItems` and `maxDepth`. Only a decoder with `returnsEventValue` has to ask `expansionLimit()` whether a limit is reached.

## A Name for `decoder:`

A name is part of the hook-file format (`change-hook-schema` skill), and only a primitive has one:

- **It works on Android and iOS, on every value that it fits:** `hex` on all bytes and numbers, `fd` on an `int` of C. A decoder for one class or platform, e.g. `cursor`, has no public name: only an entry of a registry uses it. Only frooky's own tables also name `sockaddr` (`TableDecoderName`).
- **It shows the same value in another notation,** e.g. bytes as hex. One that computes something else returns an object that says so, e.g. `{ "sha256": ... }`. There is none for Base64, gzip or JWT, as the event would show a value that the app didn't pass.
- **What differs between the platforms is an option of a primitive,** e.g. the constants in `{ bitmask: openFlags }`.
- **What a declared type already says needs no decoder,** e.g. `struct sockaddr *`, and no decoder shows bytes as another type: for a certificate, a hook file hooks `CertificateFactory.generateCertificate` or `SecCertificateCreateWithData`.
- **Only letters and digits** (`hex`, `utf16`), which a host unit test checks. A name with a `/`, also as a key of `decoder: { ... }`, is reserved for decoders that frooky doesn't include, and `frooky/` for those of the frooky project. Neither exists yet: the host rejects them with a message of its own (`reserved_decoder_hint()`).

Add the name to `SharedDecoderName` or `NativeDecoderName` in `frookySettings.ts` and its options to `inputSettings.ts`, then regenerate the schema.

## Finish

1. **Build and test** ("Testing Guide" in `AGENTS.md`): a native or shared decoder runs on both platforms.
2. **If the output for users changed,** update `docs/decoders/<language>.md`. A named decoder gets a row and a chapter in `docs/decoders/named-decoders.md`.
3. **Add it to the `03_decoders/` examples** of its kind, with the events of a real run.
