---
name: add-decoder
description: Use when adding or changing a frooky value decoder, meaning how a Java object (e.g. an Android class like Intent or Bundle, a Java interface like Map), a native type, an Objective-C object or a Swift value is turned into structured output in hook events. Also for adding a named decoder that hook files can choose with `decoder:`.
---

# Adding a decoder

How frooky picks a decoder is described in `docs/decoders/README.md#how-frooky-chooses-a-decoder`, and the parts of the code in `docs/under-the-hood/decoders.md`. Read both first.

**Start in the registry of the platform and language.** It lists everything that frooky knows about the types there:

| Values of                           | Registry in `frooky/agent/src/`                              |
| ----------------------------------- | ------------------------------------------------------------ |
| Java and Kotlin                     | `android/java/decoders/framework/javaRegistry.ts`            |
| C on Android                        | `android/native/decoders/framework/androidNativeRegistry.ts` |
| C on iOS, also in Objective-C hooks | `ios/native/decoders/framework/iosNativeRegistry.ts`         |
| Objective-C                         | `ios/objc/decoders/framework/objcRegistry.ts`                |
| Swift                               | `ios/swift/decoders/framework/swiftRegistry.ts`              |

Make the smallest change that gives the output you want. Most classes and structs need data, no code:

| The value                                                     | What to do                                                                                                                                                                          |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A class of an app or a library                                | Nothing in frooky: `types` in the hook file (`docs/decoders/README.md`)                                                                                                             |
| A class of Android or Java that frooky doesn't show well      | An entry in `javaRegistry.ts`, in the form of `types`, see [below](#an-entry-in-the-java-registry)                                                                                  |
| A new kind of list, map or text                               | An entry in the registry of the language with the function that reads it, e.g. `{ decoder: "elements", map: mapEntries }`. The functions are in `helpers/<language>Values.ts`       |
| Every type without an entry, e.g. an array or a struct        | The rules of its language: `<language>DecodingRules.ts`                                                                                                                             |
| A name of a basic C type                                      | An entry in `types` of `androidNativeRegistry.ts`, `iosNativeRegistry.ts` or both. Only if it has the same size and sign on every architecture there                                |
| A struct of the C library                                     | An entry in `scripts/native_functions/structs.yaml`, then the two `generate_*_sdk_tables.py` scripts (`scripts/AGENTS.md`)                                                          |
| Flags or constants of a system call                           | An entry in `scripts/native_functions/system_constants.yaml`, then the same scripts, and its name in `NativeBitmaskPresetName` or `NativeConstantsPresetName` (`frookySettings.ts`) |
| A value that needs code to be read, e.g. a cursor or a socket | A decoder of its own, see [below](#a-decoder-with-code)                                                                                                                             |
| A new way to decode any value, e.g. another hash              | A decoder in `src/shared/decoders/` that extends `BaseDecoder`, see [below](#a-decoder-for-all-languages)                                                                           |
| A class of Apple's or a Swift type                            | See [Objective-C and Swift decoders](#objective-c-and-swift-decoders)                                                                                                               |

## Requirements

Every decoder meets all of these, also one that is only an entry in a registry:

1. **It doesn't change the app:** neither its control flow nor the state of its objects, see [below](#no-change-of-the-app).
2. **It never crashes or blocks the app.** It doesn't wait for a lock or another thread, e.g. the main thread. On iOS, check a pointer with `hasClass()` (`helpers/objcClassInfo.ts`) before using it as an object: a wrong one can end the app instead of throwing.
3. **It is fast,** as it runs on every call, on the thread of the app. Look up classes, methods and constants once per type, and go to Java or Objective-C as rarely as possible on each call.
4. **It applies all decoder settings:** `maxItems`, `maxLength`, `maxBytesRead`, `maxDepth` and `byteFormat`, `slice` for a value with parts, and `types` for nested values. Stop reading at the limit, instead of reading everything and cutting the result. `decodeAs()` and `decodeInner()` apply them, and [a decoder with code](#a-decoder-with-code) applies them to what it reads itself.
5. **The event says what is missing:** `...` after a cut text, `"[truncated at N]"` after the last element, or a text such as `"[not read yet]"`.
6. **It throws if it can't decode a value.** frooky then logs one warning and uses the next decoder. Don't return a guess or a text such as "error".
7. **It keeps nothing about a value,** as one hook can run on several threads at the same time. A field can only cache what is right for every value of the type. Don't set `isShared` for a value that has others in it.
8. **It keeps nothing alive:** free the JNI references that it creates, and keep no object of the app after the call.
9. **It shows a value like every other language does,** e.g. bytes, large integers, `null` and `objectId`: "How values are shown" in `frooky/agent/AGENTS.md`.
10. **What is only true for one language is in the code of this language.** The shared code (`src/shared/decoders/`) knows no language: each language extends `BaseDecoderResolver`. If the shared code would need an `if` for a language, add a method that the language overrides.
11. **It is tested with frida-test against real objects,** see [Tests](#tests).

### No change of the app

On its own, frooky runs no code of the app except its `toString()` or `description`. Only a decoder that a hook file chooses can do more. [What Is a Decoder?](../../../docs/decoders/README.md#what-is-a-decoder) explains this to users: keep it true.

- **Read a field** where there is one.
- **`call` in a registry** only names methods of the platform that return what the object holds. Not allowed are:
  - I/O, or a call of another process
  - a lazy initialization (`Cipher.getProvider()`)
  - a mark on the object (`Intent.getExtras()`)
  - a moved position (`ByteBuffer.get()`, `Cursor.moveToNext()`)
  - a wait for a lock that another thread can hold while it waits for the main thread (`WebSettings.getJavaScriptEnabled()`)
- **Check every method that a `call` names:** read its source in the oldest and the newest version of Android that frooky supports. For iOS, whose source isn't public, the documentation has to say that it is a plain property.
- **Name the methods:** a pattern such as `"get*"` is only for a class that is nothing but data, e.g. a `KeySpec`, as a new version of Android can add a method.
- **Never call a method that the app can have replaced** in a subclass. `withoutAppCode()` ensures that in Java. In Objective-C and Swift, a decoder names in `static calls` what runs on the object, also what the platform sends to it itself (`objcTextInputDecoder.ts`), and `runsAppCode()` checks these methods. A plain `call` in these registries has no such check.
- **Where a call would change something, write a decoder in code** (`javaCursorDecoder.ts`, `javaByteBufferDecoder.ts`) that reads the fields behind it, works on a copy or restores the state.

### Tests

Write the tests next to the code (`*.test.ts`). frida-test runs them inside an app on the device, so they decode real objects of the platform: create them as an app does, e.g. with `Java.use("java.nio.ByteBuffer").wrap(...)`, and never replace them by a mock or a plain JavaScript object. `javaByteBufferDecoder.test.ts` is an example. Test:

- **The exact output,** with `toEqual()`.
- **The object after decoding:** its state is the same as before, e.g. the position of a buffer.
- **The settings:** a small `maxItems`, `maxLength` or `maxDepth` takes effect, and the event says so.
- **Special values:** an empty one, `null` inside it, and one that can't be decoded.

While you work, run only the affected tests:

```bash
cd frooky/agent
npm run frida-test:android -- -U ./src/android/java/decoders/javaByteBufferDecoder.test.ts   # -D <serial> for one of several devices
cd ../..
uv run scripts/devices.py test-agent -d <ios-id> -g "<title of the tests>"                   # Simulator or iPhone
```

**Run iOS code that reads memory or objects on an iPhone too:** it can end the app there although all tests pass in the Simulator.

## An entry in the Java registry

- **Look at the output without an entry first.** An object is shown by its own `toString()`, or by its fields if it has none. Most classes need nothing else.
- **An entry is what a user would write into `types`.** Try it there first, with a real app.
- **Prefer `fields` to `call`,** as reading a field has no effect. Fields of Android's classes keep their names over many versions, but check that in the source. A `call` follows [No change of the app](#no-change-of-the-app): only methods without side effects, checked in the source and named one by one.
- **Name what matters** and give it a readable name (`["mExtras", "extras"]`), rather than to show all of a class with many members.
- **`decoder: "fields"`** if its `toString()` leaves out what matters, changes the object or asks another process, `decoder: "string"` if frooky shows its fields but the text says it better, and `decoder: "objectId"` for an object that an app works with and that holds no data, e.g. a `Looper`.
- It also applies to subclasses and implementations. For one of the app, only `fields` and `objectId` apply, as they run no code of it (`withoutAppCode()` in `baseDecoderResolver.ts`). An entry for exactly this class always applies, but frooky includes none for a class of an app.
- A test checks that the class and its members exist on the device (`javaRegistry.test.ts`). Add a case with a real object and its exact output. `docs/decoders/java.md` only has a few examples of known types, so a new class doesn't go there.

## A decoder with code

It is one file with one class in every language. [Writing a Decoder](../../../docs/develop.md#writing-a-decoder) has the steps with a complete example, and [Decoder Code](../../../docs/under-the-hood/decoders.md#decoder-code) the functions of `BaseDecoder`, and what happens if `decode()` returns `undefined` or throws. [The Architecture](../../../docs/under-the-hood/decoders.md#the-architecture) shows what the parts are for.

The file is directly in `decoders/` of its language (`java<Name>Decoder.ts`), where only decoders are, and code that only reads or parses for it goes into `decoders/helpers/`. The class names its types in `static types`. An entry of a registry can also use a class for one field: `["getTime", { decoder: IsoDateDecoder }]`.

- **`decodeAs()` and `decodeInner()`** for what the event shows as it is: they apply the limits, `NULL` and `types` of the hook file.
- **`toText()`, `toBytes()`, `toList()`** for what the decoder works with: they stop at the limit and say if there is more. Never compute with a part of a value without checking that. For all of it, raise `maxLength` to `maxBytesRead`, or use `allBytes()` (`valueConverter.ts`).
- **Check in the constructor what the hook file says,** e.g. a `slice` that the decoder can't use, and in `decode()` what a call says.
- **`returnsEventValue = true`** if everything in the result is decoded already. frooky then doesn't look for bytes, pointers and objects in it. Leave it out in doubt.
- **A method with arguments in Java:** use a `JavaMethod` (`jni.ts`) on `handleOf(object)`, as `javaCursorDecoder.ts` does. A `JavaMethod` only finds classes of the platform. `JavaMethod` and `JavaField` take 1/3 to 1/10 of the time of a wrapper.
- **`callMethods()` and `toList()` can run code of the app** on a nested value, which frooky doesn't check: only use them where its class can't be one of the app.
- **C:** read other memory with the functions of `helpers/nativeMemory.ts`. An address that can't be read throws, which is fine.
- **Look up what stays the same at module level** or in the constructor, e.g. a `JavaMethod`. Keep nothing of a call in a field: two threads can run `decode()` at the same time.
- **Import as little as possible from frooky,** so that decoders from outside of frooky stay possible.

### A decoder for all languages

It is in `src/shared/decoders/`, extends `BaseDecoder` and has a `static decoderName`. One for values of C is in `src/shared/native/decoders/` and extends `NativeDecoder`.

- **Read with `this.converter`,** never by the type: then it works in every language. `fits()` says what it needs, and frooky applies it to the elements of a list on its own.
- **Nested values:** create a `ListDecoder` or a `MapDecoder` (`elementsDecoder.ts`), or use `this.innerValues.decode()`. They respect `types`, `maxItems` and `maxDepth`.
- **`expansionLimit()`** says whether `maxDepth` or the number of all elements is reached. Only a decoder with `returnsEventValue` has to ask it.

## A Name for `decoder:`

A name is part of the hook-file format (`change-hook-schema` skill), and only a primitive has one:

- **It works on Android and iOS, on every value that it fits:** `hex` on all bytes and numbers, `fd` on an `int` of C. A decoder for one class or one platform, e.g. `cursor`, has no public name: only an entry of a registry uses it. Only frooky's own tables also name `sockaddr` (`TableDecoderName`).
- **What differs between the platforms is an option of a primitive,** e.g. the constants in `{ bitmask: openFlags }`.
- **What a declared type already says needs no decoder,** e.g. `struct sockaddr *`. No decoder shows bytes as another type: for a certificate, a hook file hooks `CertificateFactory.generateCertificate` or `SecCertificateCreateWithData`.
- **Only letters and digits** (`hex`, `utf16`), which a host unit test checks. A name with a `/`, also as the key of `decoder: { acme/jwt: ... }`, is reserved for decoders that frooky doesn't include, and `frooky/` for those of the frooky project. Neither exists yet: the host rejects them with a message of its own (`reserved_decoder_hint()`), so adding them later breaks no hook file.

Add the name to `SharedDecoderName` or `NativeDecoderName` in `frookySettings.ts`, options of its own to `inputSettings.ts`, then regenerate the schema.

## Objective-C and Swift decoders

Their tests need an iOS device or the Simulator (`device-testing` skill).

- **A class or a type that the rules don't show well:** an entry in `objcRegistry.ts` (the name of the class, also for its subclasses) or `swiftRegistry.ts` (the name of the type with its module, without generic arguments), in the form of `types`, e.g. `NSDecimalNumber: { decoder: "string" }`. A Swift type that is a class in Objective-C too needs nothing: it is shown by the text of that class.
- **A kind of value that has to be read in another way,** e.g. a new collection: a function (`list`, `map`, `text`, `bytes` or `number`) in its entry, e.g. `NSSet: { decoder: "elements", list: elementsOfSet }`. The functions are in `helpers/objcValues.ts` and `helpers/swiftValues.ts`. Read Objective-C objects with `objcMessages` (`objc/objcBridgeWorkarounds.ts`), not with `new ObjC.Object()`, which takes ~40 us.
- **A named decoder** (`decoder: hex`) is shared by all languages, see [above](#a-decoder-for-all-languages). It needs a function that reads the type. Its name is in `SharedDecoderName` (`frookySettings.ts`).
- **Tests:** `objcDecoderResolver.test.ts`, `swiftDecodingRules.test.ts` and `swiftDecoderResolver.test.ts`. The pages of the languages only have a few examples of known types, so most changes need no new row there.

## Finish

1. Build the agent of the platform, both at the same time if you need both: `cd frooky/agent && npm run build:dev:android` for a Java decoder, `npm run build:dev:ios` for an Objective-C or Swift one, and both for a native or a shared one.
2. Run all agent tests on a device (see the `device-testing` skill), on all devices at once, in the background while you do step 3: `npm run test:android -- -U` on Android, and `uv run scripts/devices.py test-agent -d <ios-id>` on the iOS Simulator or an iPhone (`npm run test:ios:simulator` on a Mac). A native decoder runs on both. If no device of a platform is available, say that the new tests were not run there.
3. If user-visible output changed, update the page of the kind: `docs/decoders/java.md`, `docs/decoders/native.md`, `docs/decoders/objc.md` or `docs/decoders/swift.md`.
   - **A decoder with a name** gets a row in the table of `docs/decoders/named-decoders.md` and a chapter there.
   - **Examples:** add it to the `03_decoders/` examples of its kind in `docs/examples/`, with its `# Expected` events from a real run, one run for all changed examples (`device-testing` skill, "Run many hook files at once").
