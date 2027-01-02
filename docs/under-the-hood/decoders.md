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
- [Decoder Code](#decoder-code)
  - [Helper Functions](#helper-functions)
  - [Settings of a Value](#settings-of-a-value)
  - [If a Value Can't Be Decoded](#if-a-value-cant-be-decoded)
  - [A Decoder for All Languages](#a-decoder-for-all-languages)
- [Decoders of a Hook](#decoders-of-a-hook)
- [Names of Apple's Enums](#names-of-apples-enums)

<!-- /TOC -->

A decoder turns an argument or a return value into JSON. The code that picks it is the same in every kind of hook, and knows no language: each language extends it and says what is special about its values, e.g. which class an object has and which fields.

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

To see how frooky decodes a type, look for it or a type that it extends in the registry of its language. If it isn't there, the rules decide. Both say it in the same form: the decoder and, if it needs one, a function that reads the value. For example in Java:

| Value                   | Found in                                                    | Decoder and settings                              | Read by                             |
| ----------------------- | ----------------------------------------------------------- | ------------------------------------------------- | ----------------------------------- |
| A `TreeMap`             | The registry, as it implements `java.util.Map`              | `elements`                                        | A function for the entries of a map |
| An `X509EncodedKeySpec` | The registry, as it implements `java.security.spec.KeySpec` | `call` with all of its getters, `byteFormat: hex` | The getters                         |
| An `int`                | The rules, as it is a primitive                             | `primitive`                                       | A function for numbers              |

The terms on this page:

| Term                 | Meaning                                                                                               | Examples                                                                                                                                                         |
| -------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Known type**       | A type in a registry, with its decoder and settings, or with a decoder class that names it in `types` | `KeySpec`, `Map`, `Cipher`, `WebSettings`                                                                                                                        |
| **Rule**             | The same for all other types, by what they are                                                        | A primitive, an array, any other object                                                                                                                          |
| **Named decoder**    | A decoder that a hook file can choose. Known types and rules use them too                             | `string`, `hex`, `sha256`, `fields`, `call`, see the [full list](../decoders/named-decoders.md)                                                                  |
| **Internal decoder** | A decoder that only known types and rules can choose                                                  | For many types: `primitive`, `bytes`, `reference`, `field`. For one kind of value: `WebSettingsDecoder`, `ByteBufferDecoder`, `CursorDecoder`, `EnumCaseDecoder` |
| **Value converter**  | Reads the raw value for a decoder                                                                     | `toText()`, `toBytes()`, `toList()`                                                                                                                              |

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
- **A new decoder is found by the build.** [`generateDecoderLists.js`](../../frooky/agent/scripts/generateDecoderLists.js) writes the classes of each `decoders/` folder into `framework/decoders.generated.ts`, as the bundler only takes files that are imported. The list has no information of its own: the types and the name are in the class.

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

- **The first of the [four levels](../decoders/README.md#how-frooky-chooses-a-decoder) with a fitting decoder wins.** A decoder fits if the value converter can read what it needs, e.g. the bytes for `hex`. If the decoder [can't decode a value](#if-a-value-cant-be-decoded), the next one does.
- **A decoder that only fits the elements** of a value, e.g. `hex` on a list of `byte[]`, is applied to each of them.
- **[Nested values](../decoders/README.md#nested-values)** go through the same levels, with one level of `maxDepth` less. Each one keeps its declared type, as a value of C has no other.
- **A decoder with [code](#decoder-code) decides which of its values go through the levels.** With `long: { decoder: hex }` in `types`, the integers in the rows of a `Cursor` are shown as hex. With `int: { decoder: hex }`, the position of a `ByteBuffer` stays a number.
- **The decoder of a registry entry isn't used if it would run code of the app,** e.g. the methods of a `Map` that the app has written. The rules decide then.

### How Each Language Decodes Its Values

| Value                 | Decoder            | Java                             | C                                       | Objective-C                      | Swift (preview)                      |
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
- **Objects in other hooks:** an object of Core Foundation in a native hook, and an Objective-C object in a Swift hook, are decoded as in an Objective-C hook. A `jstring` in a native hook is read as in Java. frooky checks the reference first, as ART ends the app if it is a wrong one.
- **The numbers of an array** are read all at once, unless something names a decoder for them.
- **Wrappers cost time,** so only a decoder of one language gets a `Java.Wrapper` or an `ObjC.Object`. The shared ones get the bare reference.

See [Java](./java.md#decoders), [C](./native.md#decoders), [Objective-C](./objc.md#decoders) and [Swift](./swift.md#decoders).

### Files

All in `frooky/agent/src/`. Each language has a `decoders/` folder of its own, e.g. `android/java/decoders/`. The one of C is `shared/native/decoders/`, with `android/native/decoders/` and `ios/native/decoders/` for what only one platform has. What all languages share is in `shared/decoders/`:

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

- **An entry has the form of `types` in a hook file,** e.g. `{ decoder: { fields: [...] } }`. If the decoder needs them, it also has the functions that read a value, e.g. `{ decoder: "elements", map: mapEntries }`.
- **It applies to every class that extends or implements the type.** The closest one wins for the decoder, each setting and each function on its own, so an entry can also have only a function.
- **The settings and the functions are used apart:** with another decoder for `java.util.Map` in `types` of a hook file, a map is still read by the function of the registry.
- **A type with a decoder of its own is named in `types` of this decoder,** and frooky adds it to the registry. Two decoders for one type are an error. For C, a decoder wins over the table of structs.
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
| Add a C function, struct or constant                     | The [lists](../../known-c-apis/README.md) in `known-c-apis/`, then run the two [SDK scripts](../../scripts/AGENTS.md)                                |
| Add the name of a C type                                 | `types` in `androidNativeRegistry.ts`, `iosNativeRegistry.ts` or both                                                                                |
| Show an Objective-C class or a Swift type in another way | Its entry in `objcRegistry.ts` or `swiftRegistry.ts`                                                                                                 |
| Add a decoder with a name for hook files                 | A new `<name>Decoder.ts` with its `decoderName`, the name in `frookySettings.ts`, its options in `inputSettings.ts`, then `npm run build:jsonSchema` |
| Change which decoder wins                                | `baseDecoderResolver.ts`                                                                                                                             |
| Change how a type without an entry is shown              | `<language>DecodingRules.ts`                                                                                                                         |

## Decoder Code

What a decoder can use and return. [Writing a Decoder](../develop.md#writing-a-decoder) has the steps and a complete example.

- **`types`** are compared with the declared type of a value or the class of an object. A type of C has no `const` and no `*`, e.g. `struct session` for a `const struct session *`. A class of Objective-C has its name, and a type of Swift also its module, e.g. `Foundation.URLRequest`.
- **`calls`** in Objective-C and Swift lists the methods that the decoder calls on the object, as in [`objcTextInputDecoder.ts`](../../frooky/agent/src/ios/objc/decoders/objcTextInputDecoder.ts). If the app has replaced one of them, e.g. in a subclass, frooky doesn't use the decoder for this object.
- **`decode()`** gets the value as Frida gives it, e.g. a `Java.Wrapper`. It returns only the value, as frooky adds the type.

More decoders to read: [`nativeSockaddrDecoder.ts`](../../frooky/agent/src/shared/native/decoders/nativeSockaddrDecoder.ts) (a struct of C), [`javaCursorDecoder.ts`](../../frooky/agent/src/android/java/decoders/javaCursorDecoder.ts) (calls methods with arguments) and [`objcCertificateDecoder.ts`](../../frooky/agent/src/ios/objc/decoders/objcCertificateDecoder.ts) (needs all bytes).

### Helper Functions

Every decoder has these functions of [`BaseDecoder`](../../frooky/agent/src/shared/decoders/baseDecoder.ts):

| Function                          | What it gives                                                                                                           |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `decodeAs("char *", value)`       | The value as frooky decodes this type. The third argument has the length of a buffer: `{ length: 16 }`                  |
| `decodeInner(value)`              | An element, a field or an object as frooky decodes it                                                                   |
| `toText(value, settings)`         | `[text, hasMore]`: a text, or what `toString()` or `-description` returns, up to `maxLength`                            |
| `toBytes(value, settings)`        | `[bytes, hasMore]`: a `Uint8Array`, up to `maxLength`. A pointer of C needs a length, see [below](#settings-of-a-value) |
| `toNumber(value)`                 | A number, or a text for an integer beyond 2^53                                                                          |
| `toFields(value, "name", "size")` | An object with these fields, or with all fields if you name none                                                        |
| `callMethods(value, "getName")`   | An object with what these methods without arguments return. It runs them, so only call one that changes nothing         |
| `toList(value, settings, visit)`  | Calls `visit(element)` for each element, up to `maxItems`. Returns whether there are more                               |
| `toMap(value, settings, visit)`   | The same with `visit(key, element)`                                                                                     |

**Show what methods return,** as in [`objcTextInputDecoder.ts`](../../frooky/agent/src/ios/objc/decoders/objcTextInputDecoder.ts):

```typescript
return this.callMethods(textField, "text", "placeholder", "accessibilityIdentifier", "isSecureTextEntry");
```

**Decode a value whose type you know,** as in [`javaCursorDecoder.ts`](../../frooky/agent/src/android/java/decoders/javaCursorDecoder.ts), which reads the SQL text from a field:

```typescript
sql: this.decodeAs("java.lang.String", sqlOf.read(query)),
```

**Go through a list:**

```typescript
const elements: unknown[] = [];
const hasMore = this.toList(value, settings, (element) => elements.push(this.decodeInner(element)));
if (hasMore) elements.push(`[truncated at ${settings.maxItems}]`);
```

- **`decode()` can return objects of the app, pointers and `Uint8Array`s,** also inside of what it returns: frooky decodes them.
- **An element can only be read while `visit` runs,** as Java frees it afterwards.
- **A text that `decode()` returns isn't cut** at `maxLength`. For a text that the decoder only passes on to the event, use `decodeAs()`, which cuts it.

### Settings of a Value

The second argument of `decode()` has the [settings](../decoders/settings.md) for this value. Pass it on to the helper functions, or read what you need:

```typescript
decode(cursor: Java.Wrapper, { maxItems }: DecodeSettings) {
```

Change a setting for a single call, e.g. to read all bytes for a hash, or the 16 bytes at a pointer of C:

```typescript
const [all, hasMore] = this.toBytes(value, { ...settings, maxLength: settings.maxBytesRead });
const [iv] = this.toBytes(pointer, { ...settings, slice: { length: 16 } });
```

The constructor can reject settings that make no sense for the decoder, as in [`nativeSockaddrDecoder.ts`](../../frooky/agent/src/shared/native/decoders/nativeSockaddrDecoder.ts). frooky then logs a warning and uses the next decoder:

```typescript
constructor(context: DecoderContext<any>) {
  super(context);
  if (context.settings.slice?.offset !== undefined) throw new Error("a socket address has no 'slice.offset'");
}
```

### If a Value Can't Be Decoded

| `decode()`          | Then                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------ |
| Returns a value     | The event shows it                                                                                           |
| Returns `undefined` | The [next level](../decoders/README.md#how-frooky-chooses-a-decoder) decodes the value, e.g. by its text     |
| Throws              | The same, and frooky logs a warning once. Throw for a value that can't be read, instead of returning a guess |

The name of a field or method that doesn't exist also throws, and the warning lists the ones that do.

### A Decoder for All Languages

`hex` works on a `byte[]`, a `void *`, an `NSData` and a `Data`. Such a decoder is in `shared/decoders/`, extends `BaseDecoder` and reads with `this.converter` ([`valueConverter.ts`](../../frooky/agent/src/shared/decoders/framework/valueConverter.ts)), which has the same functions in every language. It has a name for hook files instead of `types`:

```typescript
import { toHex } from "../bytes";
import { BaseDecoder } from "./baseDecoder";
import type { DecodeSettings } from "./framework/decoderTypes";

// The bytes of a value, or the bits of a number.
export class HexDecoder extends BaseDecoder {
  static override readonly decoderName = "hex";
  override readonly returnsEventValue = true;
  private readonly hasBytes = this.converter.can("bytes");

  override fits(): boolean {
    if (!this.hasBytes) this.converter.requireLength();
    return this.converter.can("bytes", "bits");
  }

  decode(value: unknown, settings: DecodeSettings): string {
    if (!this.hasBytes) return `0x${this.converter.toBits(value).toString(16)}`;
    const [bytes, hasMore] = this.converter.toBytes(value, settings);
    return toHex(bytes) + (hasMore ? "..." : "");
  }
}
```

- **`returnsEventValue`** says that the result is only text, numbers and lists or objects of them, so that frooky doesn't look for bytes, pointers and objects of the app in it. It saves a little time.
- **`fits()`** says whether the type has what the decoder needs. If not, frooky applies the decoder to each element of a list.
- **The result is the value in another notation.** What frooky computes from it, e.g. the checksum of `sha256`, is an object that names it, so that nobody takes it for the value of the app.
- **A name is part of the hook-file format,** so it also needs an entry in the schema, see [A Name for `decoder:`](../../.agents/skills/add-decoder/SKILL.md#a-name-for-decoder).

## Decoders of a Hook

**A decoder is created once, not in each call.** In every kind of hook, there is one for each parameter and one for the return value, from the time the hook is installed. If the class of an object decides, frooky creates one with the first object of each class, and keeps it.

**Simple values share a decoder,** as creating one takes longer than looking it up. For example, 100 hooks with three `int` parameters each need one decoder for `int`, not 300.

- **Which values:** numbers, booleans, texts, bytes and addresses, if the hook file says nothing about them: no `decoder`, `slice` or limit of their own, and nothing in `types`. Other limits of the hook or the file need another decoder.
- **Which not:** lists, maps, objects and structs, as their decoder remembers what it has looked up for the values in it. A decoder class says with `isShared` whether it can be shared.
- **The name of the parameter** isn't in the decoder, so each event and each warning has the right one.

**The length of a buffer is often another argument,** which [`slice`](../decoders/settings.md#slice-decode-only-the-part-with-the-data) names, e.g. `nByte` for the SQL text of `sqlite3_prepare_v2`. frooky looks for this parameter once, when it installs the hook. In a call, it decodes the number by its type alone, as a decoder such as `hex` would give a text.

**With `-vv`,** each decoded value is in the log as `Decoded [call 42] <target> param #0 'key' (<type>, <decoder>): <value>`. The host gives the lines of one call the same color, by its number.

**Sources:**

- [`baseDecoderResolver.ts`](../../frooky/agent/src/shared/decoders/framework/baseDecoderResolver.ts), [`decoderTypes.ts`](../../frooky/agent/src/shared/decoders/framework/decoderTypes.ts), [`baseDecoder.ts`](../../frooky/agent/src/shared/decoders/baseDecoder.ts), [`valueConverter.ts`](../../frooky/agent/src/shared/decoders/framework/valueConverter.ts), [`innerValue.ts`](../../frooky/agent/src/shared/decoders/framework/innerValue.ts), [`decoderChain.ts`](../../frooky/agent/src/shared/decoders/framework/decoderChain.ts)
- [`javaRegistry.ts`](../../frooky/agent/src/android/java/decoders/framework/javaRegistry.ts), [`androidNativeRegistry.ts`](../../frooky/agent/src/android/native/decoders/framework/androidNativeRegistry.ts), [`iosNativeRegistry.ts`](../../frooky/agent/src/ios/native/decoders/framework/iosNativeRegistry.ts), [`objcRegistry.ts`](../../frooky/agent/src/ios/objc/decoders/framework/objcRegistry.ts), [`swiftRegistry.ts`](../../frooky/agent/src/ios/swift/decoders/framework/swiftRegistry.ts)
- [`javaDecodingRules.ts`](../../frooky/agent/src/android/java/decoders/framework/javaDecodingRules.ts), [`nativeDecodingRules.ts`](../../frooky/agent/src/shared/native/decoders/framework/nativeDecodingRules.ts), [`objcDecodingRules.ts`](../../frooky/agent/src/ios/objc/decoders/framework/objcDecodingRules.ts), [`swiftDecodingRules.ts`](../../frooky/agent/src/ios/swift/decoders/framework/swiftDecodingRules.ts)
- [`hookManager.ts`](../../frooky/agent/src/shared/hook/hookManager.ts) (the decoders of a hook)

## Names of Apple's Enums

A compiled iOS app has the numbers of a C enum, but not the names of its constants. So the host has a table of the enums and options in the iOS SDK, `ios-enums.json`, for [Apple's enums](../decoders/named-decoders.md#ios-hooks-apples-enums) in iOS hooks. It is generated from the C headers of the SDK, and its `sdk` field names the version.

The host uses it at two points:

| When                                          | Values                                                                                           | What the host does                                                                    |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| A hook file is loaded, after the schema check | Those whose enum the hook file names, as the declared type or with `enum`                        | Writes the names and values into the hook file's `decoder`, as if you had listed them |
| An event arrives                              | Those whose enum only the event names (type `__C.<enum>`), e.g. of a Swift hook without `params` | Replaces the number by its name, or by a list of names for options                    |

For example, the agent gets `[LAPolicy, policy]` with all constants of `LAPolicy`:

```yaml
- [LAPolicy, policy, { decoder: { constant: { LAPolicyDeviceOwnerAuthentication: 2, ... } } }]
```

- **A value has one name in what the agent gets:** the first of several constants with this value. The agent shows none of them, as it can't tell an enum of Apple's from a map in the hook file.
- **The agent has no table,** only the constants of the enums that the hook file uses. An agent that runs without the host gets these when it is built, but nothing does the second step for it. Those events keep the numbers.
- **`constant` or `bitmask`:** the table marks the enums declared as options, whose values can be combined. They get `bitmask`, the others `constant`. A `decoder` in the hook file overrides this.
- **A value inside another one** keeps its number if only the event names its enum, e.g. an element of a list. The host only looks at the arguments and the return value themselves.
- **A constant whose name could be wrong** isn't in the table: only a person can tell whether two constants with the same value mean the same, so [`enums.yaml`](../../known-c-apis/enums.yaml) lists the enums in which they don't.
- **An enum or constant that isn't in the table,** e.g. of a newer iOS version, has no name: the event keeps the number, and options show the unknown bits in hex. A native hook that declares an unknown enum as a type is skipped, see [Native Hooks: Decoders](./native.md#decoders).

**Sources:**

- [`sdk_enums.py`](../../frooky/runner/sdk_enums.py) (both steps), [`ios-enums.json`](../../frooky/ios-enums.json) (the table)
- [`sdkEnums.js`](../../frooky/agent/scripts/build_lib/sdkEnums.js) (the first step for an agent that runs without the host)
