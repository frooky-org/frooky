# Under the Hood: Decoders

How frooky chooses the decoder of a value, where its knowledge about types and functions is, and which file to change for a new one. What a hook file can declare is in [Decoders](../decoders.md).

> [!NOTE]
> **Optional reading.** You don't need this page to use frooky, to write hook files or to read the output: the pages of the [documentation index](../README.md) have all you need for that.

<!-- TOC -->

- [Registries](#registries)
- [Where to Change Something](#where-to-change-something)
- [Decoders of a Hook](#decoders-of-a-hook)
- [Names of Apple's Enums](#names-of-apples-enums)

<!-- /TOC -->

Decoders turn a parameter or return value into JSON. `BaseDecoderResolver` picks the decoder of a value in every kind of hook, in the order that [How frooky Picks a Decoder](../decoder-resolution.md) describes. It knows no language: each language extends it and says what is special about its values, e.g. which class an object has and which fields.

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 480}}}%%
flowchart TB
    subgraph android["src/android"]
        java["<b>javaDecoderResolver.ts</b><br/>javaRegistry.ts"]
        androidC["androidNativeRegistry.ts<br/>helpers/jniReferences.ts"]
    end
    subgraph ios["src/ios"]
        iosC["iosNativeRegistry.ts<br/>helpers/coreFoundation.ts"]
        objc["<b>objcDecoderResolver.ts</b><br/>objcRegistry.ts"]
        swift["<b>swiftDecoderResolver.ts</b><br/>swiftRegistry.ts"]
    end
    native["src/shared/native/decoders: <b>nativeDecoderResolver.ts</b><br/>reads memory by the C type"]
    androidC & iosC -- registry --> native
    objc -- extends --> native
    java & swift -- extends --> base
    native -- extends --> base
    base["src/shared/decoders: <b>baseDecoderResolver.ts</b><div style='text-align:left'><b>1.</b> <b>decoder</b> at the value<br/><b>2.</b> <b>types</b> in the hook file<br/><b>3.</b> Known by frooky: the registry<br/><b>4.</b> Rules of the language</div>"]
    base --> event(["the value in the event"])

    classDef java stroke:#2a9d5c,stroke-width:2px
    classDef c stroke:#c98a1b,stroke-width:2px
    classDef objc stroke:#3f86d8,stroke-width:2px
    classDef swift stroke:#e0693a,stroke-width:2px
    class java java
    class androidC,iosC,native c
    class objc objc
    class swift swift
```

The first of the [four levels](../decoder-resolution.md#the-four-levels) that names a fitting decoder wins and ends the lookup. The colors are the languages: Java, C, Objective-C and Swift.

| Part                       | Files in `frooky/agent/src/`                                                                                                                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which decoder a value gets | `shared/decoders/baseDecoderResolver.ts`                                                                                                                                                                          |
| What a language adds       | In the `decoders/` folder of each language: `<language>DecoderResolver.ts` (which class a value has, its fields and methods), `<language>Registry.ts` (level 3) and `<language>DecodingRules.ts` (level 4)        |
| Decoders of all languages  | `shared/decoders/`: `decoders.ts` (`string`, `hex`, `constant`, ...), `membersDecoder.ts` (`fields`, `call`), `elementsDecoder.ts` (`elements`)                                                                   |
| Decoders of one language   | Java: one file each, e.g. `javaByteBufferDecoder.ts`, `javaCursorDecoder.ts`. Objective-C: `objcTextInputDecoder.ts`. C: `nativeDecoders.ts`, e.g. `fd` or `utf16`. All languages on iOS: `certificateDecoder.ts` |

- **An entry says how a type is shown** (`TypeEntry`): the `decoder`, and the functions that get the data for it. The registry has entries for types by name, and the rules make one of the same form for every other type:

  ```typescript
  "java.util.Map": { decoder: "elements", map: mapEntries }, // javaRegistry.ts
  { decoder: "bytes", bytes } // what javaDecodingRules.ts gives for a byte[]
  ```

- **A decoder with code** is a file with one function, `decode(value, settings)`, for all languages ([Writing a Decoder](../develop.md#writing-a-decoder)). `codeDecoder.ts` gives it the value as a `Value`, which reads fields, methods, text, bytes and elements with the functions of the entry and of the resolver, and frees the references afterwards. What it returns can have such values in it, and only then frooky knows how deep they are, so it applies `maxDepth`. `Value` applies the other limits when it reads, and the decoder only to a text or a list that it builds itself.
- **A decoder uses the function that it needs,** whichever language it is from: `hex` takes `bytes`, so it is the same code for a `byte[]` and a `void *`. It doesn't fit a type without this function.
- **Values inside a value** go through the same four levels, with one level of `maxDepth` less.
- **The numbers of an array** are read all at once (`numbers`), unless something names a decoder for them.

`ObjcDecoderResolver` extends `NativeDecoderResolver`, as an Objective-C hook has the C values of a native hook, and objects (`objcObjects.ts`). `SwiftDecoderResolver` hands an Objective-C object to it. See [Java](./java.md#decoders), [C](./native.md#decoders), [Objective-C](./objc.md#decoders) and [Swift](./swift.md#decoders).

## Registries

A registry is the list of what frooky knows about the types of one language on one platform. A new class, type, struct or function is an entry there, and changes no other code:

| Registry in `frooky/agent/src/`                    | Holds                                                                                                               |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `android/java/decoders/javaRegistry.ts`            | Java and Kotlin classes and interfaces                                                                              |
| `android/native/decoders/androidNativeRegistry.ts` | C on Android: names of types (POSIX, `jni.h`), structs, functions, constants of system calls, JNI references        |
| `ios/native/decoders/iosNativeRegistry.ts`         | C on iOS: names of types (POSIX, Core Foundation), enums, structs, functions, constants, objects of Core Foundation |
| `ios/objc/decoders/objcRegistry.ts`                | Objective-C classes                                                                                                 |
| `ios/swift/decoders/swiftRegistry.ts`              | Types of Swift and of Apple's frameworks                                                                            |

- **An entry has the form of `types` in a hook file,** e.g. `{ decoder: { fields: [...] } }`, and the functions that get the data, if the decoder needs one: `{ decoder: "elements", map: mapEntries }`. They are in `helpers/` (`javaValues.ts`, `objcValues.ts`, `swiftValues.ts`).
- **It applies to every class that extends or implements the type,** and the closest one wins. If this would run code of the app, e.g. for a `Map` that the app has written, the rules decide instead (`withoutAppCode()`).
- **An object that the rules show well has no entry,** e.g. one with a good `toString()`.
- **The tables of C are generated** from the headers of the NDK and the iOS SDK (`*.generated.ts` next to the registry).
- **Each registry is complete for its platform.** The few names of types that Android and iOS share are in both, so `src/shared/` has no data of a platform.

## Where to Change Something

What every decoder has to meet, e.g. that it doesn't change the app and respects the limits, is in the [requirements](../../.agents/skills/add-decoder/SKILL.md#requirements). [Writing a Decoder](../develop.md#writing-a-decoder) has a complete example.

| You want to                                              | Edit                                                                                                               |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Show a type of one app in another way                    | Nothing in frooky: [`types`](../decoders.md#types-decode-all-values-of-a-type) in the hook file                    |
| Show a class of Android or Java in another way           | Its entry in `javaRegistry.ts`                                                                                     |
| Read a Java class with code                              | A new `java<Name>Decoder.ts`, and its entry in `javaRegistry.ts`                                                   |
| Add a C function, struct or constant                     | The lists in `scripts/native_functions/`, then run the two [SDK scripts](../../scripts/AGENTS.md)                  |
| Add the name of a C type                                 | `types` in `androidNativeRegistry.ts`, `iosNativeRegistry.ts` or both                                              |
| Show an Objective-C class or a Swift type in another way | Its entry in `objcRegistry.ts` or `swiftRegistry.ts`                                                               |
| Add a decoder for all languages                          | `decoders.ts`, its name in `frookySettings.ts`, its options in `inputSettings.ts`, then `npm run build:jsonSchema` |
| Add a decoder for values of C                            | `nativeDecoders.ts`, then the same                                                                                 |
| Change which decoder wins                                | `baseDecoderResolver.ts`                                                                                           |
| Change how a type without an entry is shown              | `<language>DecodingRules.ts`                                                                                       |

## Decoders of a Hook

What all kinds share, in `HookManager`:

- **Resolved once per hook**, when the hook is installed (`resolveParamDecoders()`), not per call: one decoder for each parameter and one for the return value. Where the class of an object decides, the decoder is looked up with the first object of each class, and kept.
- **`slice`**: the decoder says whether it accepts `length` and `offset` (`sliceRoles`), else the hook is skipped.
  - Each of the two is resolved to its source once: a number, the return value (`$ret`), or another parameter. That parameter is decoded by its type alone, e.g. an `int` for a buffer's length.
  - A negative length that the caller passes for a text (`isTerminatedText` of its decoder) is left out, so the text is read up to its terminator.
- **`direction`** splits the decoders into those that run on enter (`in`, `inout`) and on leave (`out`, `inout`), see [`direction`](../decoders.md#direction-declare-the-time-of-decoding).
- **Debug logs**: with `-vv`, every decoded value is logged as `Decoded [call 42] <target> param #0 'key' (<type>, <decoder>): <value>`; the host colors the logs of one call by its number.

**Sources:**

- [`baseDecoderResolver.ts`](../../frooky/agent/src/shared/decoders/baseDecoderResolver.ts), [`decoderTypes.ts`](../../frooky/agent/src/shared/decoders/decoderTypes.ts), [`decoders.ts`](../../frooky/agent/src/shared/decoders/decoders.ts), [`codeDecoder.ts`](../../frooky/agent/src/shared/decoders/codeDecoder.ts)
- [`javaRegistry.ts`](../../frooky/agent/src/android/java/decoders/javaRegistry.ts), [`androidNativeRegistry.ts`](../../frooky/agent/src/android/native/decoders/androidNativeRegistry.ts), [`iosNativeRegistry.ts`](../../frooky/agent/src/ios/native/decoders/iosNativeRegistry.ts), [`objcRegistry.ts`](../../frooky/agent/src/ios/objc/decoders/objcRegistry.ts), [`swiftRegistry.ts`](../../frooky/agent/src/ios/swift/decoders/swiftRegistry.ts)
- [`javaDecodingRules.ts`](../../frooky/agent/src/android/java/decoders/javaDecodingRules.ts), [`nativeDecodingRules.ts`](../../frooky/agent/src/shared/native/decoders/nativeDecodingRules.ts), [`objcDecodingRules.ts`](../../frooky/agent/src/ios/objc/decoders/objcDecodingRules.ts), [`swiftDecodingRules.ts`](../../frooky/agent/src/ios/swift/decoders/swiftDecodingRules.ts)
- [`hookManager.ts`](../../frooky/agent/src/shared/hook/hookManager.ts) (`resolveParamDecoders()`, `resolveDecoderArgSources()`)

## Names of Apple's Enums

A compiled iOS app has the numbers of a C enum, but not the names of its constants. The host therefore has a table of the enums and options in the iOS SDK, `ios-enums.json`, for [Apple's enums](../decoders.md#ios-hooks-apples-enums) in iOS hooks. It is generated from the SDK's C headers, and its `sdk` field names the SDK version.

The host uses the table at two points:

| When                                          | Values                                                                                           | What the host does                                                                    |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| A hook file is loaded, after the schema check | Those whose enum the hook file names, as the declared type or with `enum`                        | Writes the names and values into the hook file's `decoder`, as if you had listed them |
| An event arrives                              | Those whose enum only the event names (type `__C.<enum>`), e.g. of a Swift hook without `params` | Replaces the number by its name, or by a list of names for options                    |

For example, the agent gets `[LAPolicy, policy]` with all constants of `LAPolicy`:

```yaml
- [LAPolicy, policy, { decoder: { constant: { LAPolicyDeviceOwnerAuthentication: 2, ... } } }]
```

- **The agent has no table**, only the constants of the enums that the hook file uses. Without the host, the names in events are missing. An agent built with its hook files gets the first step at build time, from `sdkEnums.js`.
- **`constant` or `bitmask`:** the table marks the enums declared as options, whose values can be combined. They get `bitmask`, the others `constant`. A `decoder` in the hook file overrides this.
- **An enum or constant that isn't in the table**, e.g. of a newer iOS version, has no name: the event keeps the number, and options show the unknown bits in hex. An unknown name in `enum` rejects the hook file. A native hook that declares an unknown enum as a type is skipped, see [Native Hooks: Decoders](./native.md#decoders).

**Sources:**

- [`sdk_enums.py`](../../frooky/runner/sdk_enums.py) (`resolve_enums()`, `name_enums_in_events()`), [`ios-enums.json`](../../frooky/ios-enums.json)
- [`sdkEnums.js`](../../frooky/agent/scripts/build_lib/sdkEnums.js) (agents built with their hook files)
