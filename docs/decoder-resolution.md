# How frooky Picks a Decoder

frooky picks a decoder for every parameter and return value, and for every value inside them. This page describes how, in the same way for Java, native, Objective-C and Swift hooks. [Decoders](./decoders.md) lists the decoders and their settings.

<!-- TOC -->

- [The Four Levels](#the-four-levels)
  - [A Java Method That Returns Its Own Object](#a-java-method-that-returns-its-own-object)
- [Examples](#examples)
- [Values Inside a Value](#values-inside-a-value)
- [A Decoder That Doesn't Fit](#a-decoder-that-doesnt-fit)
- [Which Type Names Apply](#which-type-names-apply)
- [Settings](#settings)
- [The Rules of Each Language](#the-rules-of-each-language)
- [Find Out Why](#find-out-why)

<!-- /TOC -->

## The Four Levels

The first level that has a decoder for a value decides how it is shown. The order is the same for every language:

| Level | Name                         | Where                                                                                            | Scope                                                                 |
| :---: | ---------------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
|   1   | **`decoder` at the value**   | [`decoder`](./decoders.md#decoder-override-the-default-decoder) of the parameter or return value | This single value                                                     |
|   2   | **`types` in the hook file** | [`types`](./decoders.md#types-decode-all-values-of-a-type) at the top of the hook file           | Every value of the type in this hook file, also inside other values   |
|   3   | **Known by frooky**          | The [registries](./under-the-hood/decoders.md#registries) that frooky includes                   | Every value of a type or of a function that frooky knows              |
|   4   | **Rules of the language**    | [The Rules of Each Language](#the-rules-of-each-language)                                        | Every other value, by its type at runtime. In C, by its declared type |

```mermaid
flowchart LR
    V([a value]) --> L1
    L1["<b>1.</b> decoder<br/>at the value"]
    L2["<b>2.</b> types<br/>in the hook file"]
    L3["<b>3.</b> known<br/>by frooky"]
    L4["<b>4.</b> rules of<br/>the language"]
    L1 -- "none, or it<br/>doesn't fit" --> L2
    L2 -- "none, or it<br/>doesn't fit" --> L3
    L3 -- "none, or it<br/>doesn't fit" --> L4

    classDef user stroke:#1a9c9c,stroke-width:3px
    class L1,L2 user
```

**You control levels 1 and 2 (thick border), and they always win,** also where frooky knows more. With `int: { decoder: hex }` in `types`, the `flags` of `open` and the `opmode` of a `Cipher` are hex too, and no longer names.

### A Java Method That Returns Its Own Object

A builder or an `Editor` returns the object that the method was called on, and the arguments already show what the call changed. As part of level 3, frooky only shows the class and the [`objectId`](./decoders.md#objectid-follow-an-object) of such a return value, here for `putString()` of an `Editor`:

```json
{ "type": "android.content.SharedPreferences.Editor", "value": "android.app.SharedPreferencesImpl.EditorImpl", "objectId": "b5c689b" }
```

The `objectId` is the one of the event. This applies if:

- **The hook file has no decoder for the value,** neither in `returns` nor in `types`, where an entry for a superclass or an interface counts too. `returns: { decoder: fields }` shows all fields of the object.
- **The object would be shown by its fields or by what its methods return.** One that is shown by its text or its elements stays as it is, e.g. a `StringBuilder` or a `JSONObject`.
- **`returns` has no `returnFilter` and no `set`,** as both use the decoded value.

Objective-C and Swift hooks have no such rule: they show the object like any other value.

## Examples

What the event shows without a setting, with a `decoder` at the value, and with an entry in `types`. The number is the level that decides.

**Java:**

| Value                         | No setting                                                           | `decoder` at the value                                                                  | `types`                                                                  |
| ----------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `int`                         | **4** `42`                                                           | **1** `hex`: `"0x2a"`                                                                   | **2** `int: { decoder: hex }`: `"0x2a"`, as for every `int`              |
| `byte[]`                      | **4** `"Hello frooky"`                                               | **1** `hex`: `"0x48656c6c6f2066726f6f6b79"`                                             | **2** `"byte[]": { decoder: hex }`: the same, for every `byte[]`         |
| `Intent`                      | **3** `{ "action": "android.intent.action.VIEW", "data": ..., ... }` | **1** `string`: `"Intent { act=android.intent.action.VIEW dat=... (has extras) }"`      | **2** `{ fields: [...] }` or `{ call: [...] }`: only what you name       |
| The `opmode` in a `Cipher`    | **3** `"ENCRYPT_MODE"`                                               | **1** `{ fields: [[opmode, { decoder: hex }]] }` at the `Cipher`: `{ "opmode": "0x1" }` | **2** `int: { decoder: hex }`: `"0x1"`, as for every `int`               |
| `Session`, a class of the app | **4** `{ "createdAt": 0, "token": "eyJ...", "user": { ... } }`       | **1** `string`: its `toString()`, `"org.owasp.mastestapp.Session@5b10c68"`              | **2** `{ fields: [token, user], call: [isExpired] }`: only what you name |

**Native:**

| Value                                 | No setting                                                                | `decoder` at the value               | `types`                                                                         |
| ------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------- |
| `flags` of `open`                     | **3** `["O_WRONLY", "O_CREAT", "O_TRUNC", "O_CLOEXEC"]`                   | **1** `hex`: `"0x80241"`             | **2** `int: { decoder: hex }`: `"0x80241"`, as for every `int`                  |
| `struct stat *`                       | **4** `{ "st_dev": 18, "st_ino": 10, ... }`, with the fields from level 3 | **1** `hex`: the bytes of the struct | **2** `{ fields: [st_mode, st_size] }`: only what you name                      |
| `enum log_level`, declared by the app | No event: frooky doesn't know the type and skips the hook                 | No event                             | **2** `enum log_level: [int, { decoder: { constant: { WARN: 5 } } }]`: `"WARN"` |

**Objective-C and Swift (preview):**

| Value                                        | No setting                                                                        | `decoder` at the value                                                            | `types`                                                                                        |
| -------------------------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `NSData *`                                   | **3** `"frooky"`                                                                  | **1** `hex`: `"0x66726f6f6b79"`                                                   | **2** `NSData: { decoder: hex }`: the same, for every `NSData`                                 |
| `Foundation.Date` of Swift                   | **3** `"2001-01-01T00:00:00.000Z"`                                                | **3** `hex` doesn't fit: a warning, and `"2001-01-01T00:00:00.000Z"`              | **3** `{ decoder: hex }`: the same                                                             |
| An instance of the Swift class `JSONEncoder` | **4** its fields, `{ "options": { "outputFormatting": { "rawValue": 0 }, ... } }` | **1** `{ fields: outputFormatting }`: `{ "outputFormatting": { "rawValue": 0 } }` | **2** `Foundation.JSONEncoder: { decoder: { fields: outputFormatting } }`: the same everywhere |

A `decoder` counts for one value only. Here, the hook on `receiveData:` gets and returns the same `NSData`:

```yaml
hookCollections:
  - objcClass: MastgObjcTest
    hooks:
      - method: "-receiveData:"
        params:
          - [NSData *, data, { decoder: hex }]
```

```json
{ "argsIn": [{ "type": "NSData *", "name": "data", "value": "0x66726f6f6b79" }], "returnValue": { "type": "id", "value": { "type": "NSData", "value": "frooky" } } }
```

With `types`, both are hex, also where the declared type is only `id`:

```yaml
types:
  NSData: { decoder: hex }

hookCollections:
  - objcClass: MastgObjcTest
    hooks:
      - method: "-receiveData:"
        params:
          - [NSData *, data]
```

```json
{ "argsIn": [{ "type": "NSData *", "name": "data", "value": "0x66726f6f6b79" }], "returnValue": { "type": "id", "value": { "type": "NSData", "value": "0x66726f6f6b79" } } }
```

## Values Inside a Value

The elements of a list, the values of a map, the fields of an object or a struct, and what a pointer points to are values of their own: each of them goes through the levels again.

- **A decoder that only fits the elements is used for them,** at any level. `decoder: hex` on a `List<byte[]>`, an `NSArray` or a `char **` shows each element as hex.
- **The keys of a map are names.** Nothing in the hook file changes them, also not `maxLength`, only the values. `decoder: hex` on an `NSDictionary` shows `{ "user": { "type": "NSString", "value": "0x61646d696e" } }`.
- **A field can have a decoder of its own,** e.g. in [`decoder: { fields: [[key, { decoder: hex }]] }`](./decoders.md#fields-choose-the-fields-to-show) or in the `fields` of a [struct](./decoders-native.md#structs). It is level 1 for this field, or level 3 for a field of a struct or a class that frooky knows.
- **The numbers of a `ByteBuffer` and of the rows of a `Cursor` stay numbers.** frooky reads these two with [code](./develop.md#writing-a-decoder), so `int: { decoder: hex }` in `types` doesn't change e.g. the position of the buffer. Texts and bytes in them go through the levels.

## A Decoder That Doesn't Fit

frooky never drops a value because of its decoder. If a decoder doesn't fit the type, fails on the value, or doesn't exist for this kind of hook, frooky logs a warning, once per parameter or return value, and the next level decides:

```text
Decoder 'hex' doesn't fit Foundation.Date 'date'
```

If no level can read a value, frooky shows its address, or for an object its class and a number, e.g. `com.example.LoginView@75da55a`. A value without either is `null`.

## Which Type Names Apply

An object can have several types. frooky looks for each of them in `types`, then for each of them in what it knows. **The closest type wins:**

| Hooks       | Type of the value                                                                       | Looked up in this order                                                                                    | Written in `types` as                                                                   |
| ----------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Java        | The class at runtime, not the declared one                                              | The class, its superclasses, its interfaces                                                                | `com.example.Session`, `Session` for the class in any package, `"byte[]"`               |
| Native      | The declared type, as a value has no type at runtime                                    | The declared name, then the types that it stands for, e.g. `GLfloat`, then `float`                         | `GLfloat`, `int`, `struct stat`. An entry for a struct applies to the pointer to it too |
| Objective-C | The class at runtime. A C value has its declared type, as in native hooks               | The class, its superclasses. A private class is found by its public one, e.g. `__NSCFString` by `NSString` | `NSData`, without the `*`                                                               |
| Swift       | The type in the method's symbol, or the one at runtime for a class, `Any` or a protocol | The type, and for a class its superclasses                                                                 | As in `params`: `Foundation.Data` or `Data`, `[UInt8]`, and `Array` for every array     |

- **All types in `types` come before those that frooky knows.** An entry for a superclass wins over frooky's entry for the class itself: `java.lang.Object: { decoder: string }` also changes an `Intent`.
- **The type that you declare in `params`** only chooses the overload in Java. In C it decides: the same buffer is `"0x7dd2d864b2a3"` as a `void *`, and `"Hello frooky"` as a `char *`.
- **Java:** a `String`, a number such as `Integer` and an array only have their own name, e.g. an entry for `java.lang.Object` or `java.lang.Number` doesn't apply to them.
- **Swift:** `Data` and `NSData` are two types, so each needs an entry of its own. `[UInt8]` is closer than `Array`.

## Settings

`maxLength`, `maxItems`, `maxDepth`, `maxBytesRead`, `byteFormat` and `slice` follow the same levels, and **each setting is looked up on its own.** A parameter with only `{ maxLength: 20 }` keeps the decoder from `types`, from frooky or from a rule. [Scope of Settings and Decoders](./hook-files.md#scope-of-settings-and-decoders) and [Settings Precedence](./hook-files.md#settings-precedence) also cover the settings of the hook, the collection and the file.

## The Rules of Each Language

**Level 3 shows the common types,** as frooky knows them by name. An entry also applies to every class that extends or implements the type: `HashMap` and `TreeMap` are shown as a `Map`.

| Shown as                         | Java                                                                                    | Objective-C                                         | Swift                                            |
| -------------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------ |
| Its value                        | `String`, `Integer` and the like, `Date`, every enum                                    | `NSString`, `NSNumber`, `NSURL`, `NSData`, `NSDate` | `String`, `Character`, `Data`, `[UInt8]`, `Date` |
| Its elements                     | `Map`, `Iterable` (every list and set), `Bundle`                                        | `NSArray`, `NSSet`, `NSDictionary`                  | `Array`, `Set`, `Dictionary`                     |
| What matters most, not all of it | `Intent`, `Cipher`, `X509Certificate` and [many more](./decoders-java.md#known-classes) | `UITextField`, `UITextView`                         |                                                  |

**Level 4 has rules for all other types.** They decide by what a value is, from top to bottom:

| Java                                                    | Native                                                             | Objective-C                                               | Swift                                                                                      |
| ------------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| A primitive, e.g. `int`: its value                      | A number: its value                                                | A C value: as in native hooks                             | A number, e.g. `Int`: its value                                                            |
| A `byte[]` or `char[]`: text or bytes                   | A `char *` or UTF-16: its text                                     | A struct by value: its fields                             | An enum: the name of its case, with its payload                                            |
| Any other array: its elements                           | A buffer with a `slice`: its bytes, other pointers: their elements |                                                           | A struct or a tuple: its fields, or its text if it is an Objective-C class too, e.g. `URL` |
|                                                         | A pointer to a known type: what it points to                       |                                                           |                                                                                            |
| **An object with a `toString()` of its own:** this text | A struct of `types`: its fields                                    | **An object with a `-description` of its own:** this text | **An object with a `description` or `debugDescription`:** this text                        |
| **Any other object:** its fields                        | Any other pointer: its address                                     | **Any other object:** its fields                          | **Any other object:** its fields                                                           |

**Objects** are shown in the same way in Java, Objective-C and Swift: by the text that their class gives, otherwise by their fields. For the fields, these limits apply:

- **Empty fields** (`null` or `nil`) are left out.
- **Two levels:** the fields of an object inside the object are shown, but not those of an object inside that one.
- **By its class and a number,** e.g. `Session@75da55a`, on iOS `Session@0x283f2a0c0`, frooky shows an object on the third level, one with more than 50 fields, and one that has no field with a value. The number is its [`objectId`](./output.md#objectid).

With [`decoder: fields`](./decoders.md#fields-choose-the-fields-to-show), you see all fields of an object, also empty ones and more than 50.

The pages of the languages have the details: [Java](./decoders-java.md), [native](./decoders-native.md), [Objective-C](./decoders-objc.md), [Swift](./decoders-swift.md).

**A `Map` or a list that the app has written itself** is shown by the rules, as going through its elements would call the methods of the app. `decoder: elements` in the hook file shows them.

Levels 3 and 4 don't change the flow or the state of the app, see [Decoding Doesn't Change the App](./decoders.md#decoding-doesnt-change-the-app).

## Find Out Why

With `-v`, frooky logs which decoder a type gets, and from which level:

```text
Decoder for org.owasp.mastestapp.UserProfile: fields ('types' of the hook file: org.owasp.mastestapp.UserProfile)
Decoder for android.content.pm.LabeledIntent: fields (known by frooky: android.content.Intent)
Decoder for java.util.TreeMap: elements (known by frooky: java.util.Map)
Decoder for org.owasp.mastestapp.Session: fields (default)
```

| In the log                                                                                         | Level |
| -------------------------------------------------------------------------------------------------- | ----- |
| Not logged, as the `decoder` is next to the value in the hook file                                 | 1     |
| Not logged, as a Java method [returned its own object](#a-java-method-that-returns-its-own-object) | 3     |
| `'types' of the hook file: <type>`                                                                 | 2     |
| `known by frooky: <type>`                                                                          | 3     |
| `default`                                                                                          | 4     |

Examples: [Java](./examples/android/java/03_decoders/04_decoder_resolution.yaml), [native](./examples/android/native/03_decoders/11_types_with_settings.yaml), [Objective-C](./examples/ios/objc/03_decoders/05_types.yaml), [Swift](./examples/ios/swift/03_decoders/06_types.yaml)
