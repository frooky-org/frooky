# Under the Hood: Decoders

How frooky chooses the decoder of a value, where its knowledge about types and functions is, and which file to change for a new one. What a hook file can declare is in [Decoders](../decoders/README.md).

> [!NOTE]
> **Optional reading.** You don't need this page to use frooky, to write hook files or to read the output: the pages of the [documentation index](../README.md) have all you need for that.

<!-- TOC -->

- [At a Glance](#at-a-glance)
- [The Architecture](#the-architecture)
  - [How a Decoder Is Chosen](#how-a-decoder-is-chosen)
  - [How Each Language Decodes Its Values](#how-each-language-decodes-its-values)
  - [Files](#files)
- [Registries](#registries)
- [Where to Change Something](#where-to-change-something)
- [Decoders of a Hook](#decoders-of-a-hook)
- [Names of Apple's Enums](#names-of-apples-enums)

<!-- /TOC -->

Decoders turn a parameter or return value into JSON. `BaseDecoderResolver` picks the decoder of a value in every kind of hook, in the order that [How frooky Chooses a Decoder](../decoders/README.md#how-frooky-chooses-a-decoder) describes. It knows no language: each language extends it and says what is special about its values, e.g. which class an object has and which fields.

## At a Glance

frooky decodes a value by its type. It searches one list from top to bottom, and the first entry that fits gives the decoder:

```text
the value itself    decoder: hex at a parameter        hook file
types               com.example.Session: ...           hook file
known types         java.util.Map: ...                 <language>Registry.ts
rules               a primitive, an array, an object   <language>DecodingRules.ts
      |
      v
the decoder         decode(value, settings)            <name>Decoder.ts
      |             reads the value with
      v
the value converter toText(), toBytes(), toList()      <language>ValueConverter.ts
```

To see how frooky decodes a type, look for it or a type that it extends in the registry of its language. If it isn't there, the rules decide. Both say it in the same form, the decoder and how to read the value:

```typescript
// javaRegistry.ts, by the name of the type
"java.util.Map": { decoder: "elements", map: mapEntries },
"java.security.spec.KeySpec": { decoder: GETTERS, byteFormat: "hex" },

// javaDecodingRules.ts, by what the type is
if (isPrimitive(type)) return { decoder: "primitive", ...numberReaders(type) };
```

| Term                 | Meaning                                                                                               | Examples                                                                                                                                                                     |
| -------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Known type**       | A type in a registry, with its decoder and settings, or with a decoder class that names it in `types` | `KeySpec`, `Map`, `Cipher`, `WebSettings`                                                                                                                                    |
| **Rule**             | The same for all other types, by what they are                                                        | A primitive, an array, any other object                                                                                                                                      |
| **Named decoder**    | A decoder that a hook file can choose. Known types and rules use them too                             | `string`, `hex`, `sha256`, `fields`, `call`, see the [full list](../decoders/named-decoders.md)                                                                              |
| **Internal decoder** | A decoder that only known types and rules can choose                                                  | For many types: `primitive`, `bytes`, `reference`, `objectId`, `field`. For one kind of value: `WebSettingsDecoder`, `ByteBufferDecoder`, `CursorDecoder`, `EnumCaseDecoder` |
| **Value converter**  | Reads the raw value for a decoder                                                                     | `toText()`, `toBytes()`, `toList()`                                                                                                                                          |

## The Architecture

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 420}}}%%
flowchart LR
    raw(["raw value of Frida<br/>Java.Wrapper, NativePointer,<br/>ObjC.Object, Swift value"])
    decoder["<b>Decoder</b><br/>e.g. HexDecoder<br/>decode(value, settings)"]
    converter["<b>ValueConverter</b> of the language<br/>e.g. JavaValueConverter"]
    event(["the value in the event"])
    resolver["<b>DecoderResolver</b> of the language"]
    raw --> decoder --> event
    decoder -- "toBytes(value)" --> converter
    converter -- "[bytes, hasMore]" --> decoder
    resolver -. "when the hook is installed:<br/>creates the decoder with its converter" .-> decoder

    classDef shared stroke:#e0693a,stroke-width:2px
    class decoder shared
```

| Part                 | Its question                      | Classes                                                                                                                                                                                                                           |
| -------------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Decoder**          | What does the event show?         | `BaseDecoder`. The ones for all languages extend it (`StringDecoder`, `HexDecoder`, `ElementsDecoder`), and so do `JavaDecoder`, `NativeDecoder`, `ObjcDecoder` and `SwiftDecoder` for decoders of one language (`CursorDecoder`) |
| **Value converter**  | How is a value of this type read? | `BaseValueConverter`, with `JavaValueConverter`, `NativeValueConverter`, `ObjcValueConverter` (extends the one of C) and `SwiftValueConverter`                                                                                    |
| **Decoder resolver** | Which decoder gets this value?    | `BaseDecoderResolver`, with `JavaDecoderResolver`, `NativeDecoderResolver`, `ObjcDecoderResolver` (extends the one of C) and `SwiftDecoderResolver`                                                                               |

- **A decoder gets the raw value and decides what it needs.** `HexDecoder` calls `toBytes()`, `StringDecoder` calls `toText()`. So there is one `HexDecoder`, and only the reading differs between a `byte[]` and a `void *`.
- **The value converter is a strategy:** the resolver gives each decoder the one of its language, and the decoder doesn't know which one it is. It only reads: up to a limit, and says whether there is more. The decoder writes the `...`.
- **A decoder of one language** can work with the raw value directly, and use the converter where it helps ([Writing a Decoder](../develop.md#writing-a-decoder)).
- **A new decoder is found by the build.** `scripts/generateDecoderLists.js` writes the classes of each `decoders/` folder into `framework/decoders.generated.ts`, as the bundler only takes files that are imported. The list has no information of its own: the types and the name are in the class.

### How a Decoder Is Chosen

```mermaid
flowchart TB
    type["Type of the parameter, as declared"] --> known{"Does it say what the value is?"}
    known -- "yes: int, String, char *" --> now["when the hook is installed"]
    known -- "no: Object, id, Any" --> later["with the first value of each class"]
    now & later --> levels["<div style='text-align:left'><b>1.</b> <b>decoder</b> at the value<br/><b>2.</b> <b>types</b> in the hook file<br/><b>3.</b> The known types: the registry, and the types of the decoders<br/><b>4.</b> The rules of the language</div>"]
    levels --> created["The first decoder that fits is created, and kept for all further calls"]
    created -- "nested values start again" --> type
```

- **The first of the [four levels](../decoders/README.md#how-frooky-chooses-a-decoder) with a fitting decoder wins.** A decoder fits if the converter can read what it needs (`fits()`). If it throws or returns `undefined` for a value, the next one decodes it (`decodersThatFit()`).
- **A decoder that only fits the elements** of a value, e.g. `hex` on a list of `byte[]`, is applied to each of them (`create()`).
- **[Nested values](../decoders/README.md#nested-values)** go through the same levels, with one level of `maxDepth` less. Each one keeps its declared type, as a value of C has no other.
- **The numbers of a `ByteBuffer` and of the rows of a `Cursor` stay numbers.** frooky reads these two with [code](../develop.md#writing-a-decoder), so `int: { decoder: hex }` in `types` doesn't change e.g. the position of the buffer. Texts and bytes in them go through the levels.
- **An entry of the registry is only used if it runs no code of the app** (`withoutAppCode()`).

### How Each Language Decodes Its Values

| Value                 | Decoder            | Java                             | C                                       | Objective-C                      | Swift                                |
| --------------------- | ------------------ | -------------------------------- | --------------------------------------- | -------------------------------- | ------------------------------------ |
| A text                | `StringDecoder`    | `String`, or `toString()`        | `char *` up to the `\0`, or its length  | `NSString`, or `-description`    | `String`, or `-description`          |
| Bytes                 | `BytesDecoder`     | `byte[]` through JNI             | Memory with a length                    | `NSData`                         | `Data`, `[UInt8]`                    |
| A number or a boolean | `PrimitiveDecoder` | Primitives and their boxed types | The bits of the register                | `NSNumber`, and the numbers of C | `Int`, `Double`                      |
| A list                | `ListDecoder`      | Arrays, `Iterable`               | An array, or a pointer with a length    | `NSArray`, `NSSet`               | `Array`, `Set`, a tuple              |
| A map                 | `MapDecoder`       | `Map`, `Bundle`                  | -                                       | `NSDictionary`                   | `Dictionary`                         |
| An object             | `FieldsDecoder`    | Its fields through JNI           | The fields of a struct, by their offset | Its instance variables           | Its stored fields, from the metadata |
| A pointer             | `PointeeDecoder`   | -                                | What it points to, by its declared type | As in C                          | -                                    |
| Else                  | `ReferenceDecoder` | Class and id                     | The address                             | Class and address                | Class and address                    |

- **C and Objective-C:** an Objective-C hook has the C values of a native hook and objects, so its resolver and converter extend those of C.
- **Objects in other hooks:** an object of Core Foundation in a native hook, and an Objective-C object in a Swift hook, are decoded as in an Objective-C hook. A `jstring` in a native hook is read as in Java, after a check of the reference.
- **The numbers of an array** are read all at once (`numbers`), unless something names a decoder for them.
- **Wrappers cost time,** so only a decoder of one language gets a `Java.Wrapper` or an `ObjC.Object`. The shared ones get the bare reference.

See [Java](./java.md#decoders), [C](./native.md#decoders), [Objective-C](./objc.md#decoders) and [Swift](./swift.md#decoders).

### Files

All in `frooky/agent/src/`. Each language has a `decoders/` folder of its own, e.g. `android/java/decoders/`, and what all languages share is in `shared/decoders/`:

```text
decoders/
├─ javaDecoder.ts          the base class of the decoders below
├─ javaCursorDecoder.ts    one file per decoder
├─ ...
├─ framework/              chooses a decoder, and reads the values
└─ helpers/                functions that read or parse something
```

| File                                        | Holds                                                                                                                                         |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `shared/decoders/<name>Decoder.ts`          | One decoder for all languages, e.g. `hexDecoder.ts`                                                                                           |
| `<language><Name>Decoder.ts`                | One decoder of the language, e.g. `javaCursorDecoder.ts`                                                                                      |
| `framework/<language>ValueConverter.ts`     | Reads the values with the functions that the registry and the rules name, and finds their fields and methods. The functions are in `helpers/` |
| `framework/<language>DecoderResolver.ts`    | Which class a value has, and what else the choice needs                                                                                       |
| `framework/<language>Registry.ts`           | Level 3: the known types, with the decoder, its settings and the functions that read a value                                                  |
| `framework/<language>DecodingRules.ts`      | Level 4: the same for every other type, by what it is, e.g. an array                                                                          |
| `shared/decoders/framework/innerValue.ts`   | The nested values: how deep they are, and what `decode()` has returned                                                                        |
| `shared/decoders/framework/decoderChain.ts` | What a hook calls: the chosen decoder with the ones after it, which returns `{ type, name, value }`                                           |

## Registries

A registry is the list of what frooky knows about the types of one language on one platform. A new class, type, struct or function is an entry there, and changes no other code:

| Registry in `frooky/agent/src/`                              | Holds                                                                                                               |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `android/java/decoders/framework/javaRegistry.ts`            | Java and Kotlin classes and interfaces                                                                              |
| `android/native/decoders/framework/androidNativeRegistry.ts` | C on Android: names of types (POSIX, `jni.h`), structs, functions, constants of system calls, JNI references        |
| `ios/native/decoders/framework/iosNativeRegistry.ts`         | C on iOS: names of types (POSIX, Core Foundation), enums, structs, functions, constants, objects of Core Foundation |
| `ios/objc/decoders/framework/objcRegistry.ts`                | Objective-C classes                                                                                                 |
| `ios/swift/decoders/framework/swiftRegistry.ts`              | Types of Swift and of Apple's frameworks                                                                            |

- **An entry has the form of `types` in a hook file,** e.g. `{ decoder: { fields: [...] } }`. If the decoder needs them, it also has the functions that read a value (`ValueReaders`), e.g. `{ decoder: "elements", map: mapEntries }`. The closest type wins for the decoder, each setting and each function on its own, so an entry can also have only a function.
- **The settings and the functions are used apart** (`settingsIn()`, `readersIn()`): with another decoder for `java.util.Map` in `types` of a hook file, a map is still read by `mapEntries`.
- **A type with a decoder of its own is named there,** in `types` of the class, and frooky adds it to the registry (`withDecoders()`). Two decoders for one type are an error. For C, a decoder wins over the table of structs.
- **It applies to every class that extends or implements the type,** and the closest one wins. If this would run code of the app, e.g. for a `Map` that the app has written, the rules decide instead (`withoutAppCode()`).
- **An object that the rules show well has no entry,** e.g. one with a good `toString()`.
- **The tables of C are generated** from the headers of the NDK and the iOS SDK (`*.generated.ts` next to the registry).
- **Each registry is complete for its platform.** The few names of types that Android and iOS share are in both, so `src/shared/` has no data of a platform.

## Where to Change Something

What every decoder has to meet, e.g. that it doesn't change the app and respects the limits, is in the [requirements](../../.agents/skills/add-decoder/SKILL.md#requirements). [Writing a Decoder](../develop.md#writing-a-decoder) has a complete example.

| You want to                                              | Edit                                                                                                                                                 |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Show a type of one app in another way                    | Nothing in frooky: [`types`](../decoders/README.md#types-decode-all-values-of-a-type) in the hook file                                               |
| Show a class of Android or Java in another way           | Its entry in `javaRegistry.ts`                                                                                                                       |
| Decode a type with code                                  | A new `<language><Name>Decoder.ts` with its `types`                                                                                                  |
| Read a new kind of map, list or text                     | An entry in the registry with a function, e.g. `map: mapEntries`. The functions are in `helpers/<language>Values.ts`                                 |
| Add a C function, struct or constant                     | The lists in `scripts/native_functions/`, then run the two [SDK scripts](../../scripts/AGENTS.md)                                                    |
| Add the name of a C type                                 | `types` in `androidNativeRegistry.ts`, `iosNativeRegistry.ts` or both                                                                                |
| Show an Objective-C class or a Swift type in another way | Its entry in `objcRegistry.ts` or `swiftRegistry.ts`                                                                                                 |
| Add a decoder with a name for hook files                 | A new `<name>Decoder.ts` with its `decoderName`, the name in `frookySettings.ts`, its options in `inputSettings.ts`, then `npm run build:jsonSchema` |
| Change which decoder wins                                | `baseDecoderResolver.ts`                                                                                                                             |
| Change how a type without an entry is shown              | `<language>DecodingRules.ts`                                                                                                                         |

## Decoders of a Hook

What all kinds share, in `HookManager`:

- **Resolved once per hook**, when the hook is installed (`resolveParamDecoders()`), not per call: one decoder for each parameter and one for the return value. Where the class of an object decides, the decoder is looked up with the first object of each class, and kept.
- **Simple values share a decoder:** numbers, booleans, texts, bytes and addresses of the same type use one decoder in all hooks of the language (`decoderOfValue()`), as creating one takes longer than looking it up.
  - Only if the hook file says nothing about the value: no `decoder`, `slice` or limit of its own, and nothing in `types` about its type.
  - Only a decoder whose class has `isShared` is shared. Lists, maps, objects and structs aren't, as their decoders remember what they have looked up for the values in them.
  - The name of the parameter and its warnings stay with the parameter.
- **`slice`**: a hook with a `slice` on a value without parts, e.g. an `int`, is skipped (`isSliceable()`). A decoder checks in its constructor whether it can use it.
  - Each of the two is resolved to its source once: a number, the return value (`$ret`), or another parameter. That parameter is decoded by its type alone, e.g. an `int` for a buffer's length.
  - A negative length that the caller passes for a text (`isTerminatedText` of its decoder) is left out, so the text is read up to its terminator.
- **`direction`** splits the decoders into those that run on enter (`in`, `inout`) and on leave (`out`, `inout`), see [`direction`](../decoders/settings.md#direction-declare-the-time-of-decoding).
- **Debug logs**: with `-vv`, every decoded value is logged as `Decoded [call 42] <target> param #0 'key' (<type>, <decoder>): <value>`; the host colors the logs of one call by its number.

**Sources:**

- [`baseDecoderResolver.ts`](../../frooky/agent/src/shared/decoders/framework/baseDecoderResolver.ts), [`decoderTypes.ts`](../../frooky/agent/src/shared/decoders/framework/decoderTypes.ts), [`baseDecoder.ts`](../../frooky/agent/src/shared/decoders/baseDecoder.ts), [`valueConverter.ts`](../../frooky/agent/src/shared/decoders/framework/valueConverter.ts), [`innerValue.ts`](../../frooky/agent/src/shared/decoders/framework/innerValue.ts), [`decoderChain.ts`](../../frooky/agent/src/shared/decoders/framework/decoderChain.ts)
- [`javaRegistry.ts`](../../frooky/agent/src/android/java/decoders/framework/javaRegistry.ts), [`androidNativeRegistry.ts`](../../frooky/agent/src/android/native/decoders/framework/androidNativeRegistry.ts), [`iosNativeRegistry.ts`](../../frooky/agent/src/ios/native/decoders/framework/iosNativeRegistry.ts), [`objcRegistry.ts`](../../frooky/agent/src/ios/objc/decoders/framework/objcRegistry.ts), [`swiftRegistry.ts`](../../frooky/agent/src/ios/swift/decoders/framework/swiftRegistry.ts)
- [`javaDecodingRules.ts`](../../frooky/agent/src/android/java/decoders/framework/javaDecodingRules.ts), [`nativeDecodingRules.ts`](../../frooky/agent/src/shared/native/decoders/framework/nativeDecodingRules.ts), [`objcDecodingRules.ts`](../../frooky/agent/src/ios/objc/decoders/framework/objcDecodingRules.ts), [`swiftDecodingRules.ts`](../../frooky/agent/src/ios/swift/decoders/framework/swiftDecodingRules.ts)
- [`hookManager.ts`](../../frooky/agent/src/shared/hook/hookManager.ts) (`resolveParamDecoders()`, `resolveDecoderArgSources()`)

## Names of Apple's Enums

A compiled iOS app has the numbers of a C enum, but not the names of its constants. The host therefore has a table of the enums and options in the iOS SDK, `ios-enums.json`, for [Apple's enums](../decoders/named-decoders.md#ios-hooks-apples-enums) in iOS hooks. It is generated from the SDK's C headers, and its `sdk` field names the SDK version.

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
