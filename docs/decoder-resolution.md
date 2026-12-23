# How frooky Picks a Decoder

frooky picks a decoder for every parameter and return value, and for every value inside them. This page describes how, in the same way for Java, native, Objective-C and Swift hooks. [Decoders](./decoders.md) lists the decoders and their settings.

<!-- TOC -->

- [The Four Levels](#the-four-levels)
- [Examples](#examples)
- [Values Inside a Value](#values-inside-a-value)
- [A Decoder That Doesn't Fit](#a-decoder-that-doesnt-fit)
- [Which Type Names Apply](#which-type-names-apply)
- [Settings](#settings)
- [The Rules of Each Language](#the-rules-of-each-language)
- [Find Out Why](#find-out-why)

<!-- /TOC -->

## The Four Levels

The first level that has a decoder for a value decides how it is shown:

| Level | Source                                                                                               | Applies to                                  | Example                                                                                         |
| :---: | ---------------------------------------------------------------------------------------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------- |
|   1   | The [`decoder`](./decoders.md#decoder-override-the-default-decoder) of the parameter or return value | This one value                              | `["byte[]", key, { decoder: hex }]`                                                             |
|   2   | [`types`](./decoders.md#types-decode-all-values-of-a-type) at the top of the hook file               | Every value of the type in the hook file    | `types: { NSData: { decoder: hex } }`                                                           |
|   3   | What frooky knows about types and functions                                                          | Every value of the type, or of the function | A `Cipher` by its transformation, mode and IV, the `flags` of `open` by name                    |
|   4   | The [rules of the language](#the-rules-of-each-language)                                             | Every other value                           | A list by its elements, an `int *` by the `int` that it points to, a Swift struct by its fields |

You control levels 1 and 2, and they always win over levels 3 and 4.

```mermaid
flowchart TD
    V[Value] --> D{"1. decoder of the parameter<br>or return value?"}
    D -- yes --> S[Shown]
    D -- "no, or it doesn't fit" --> T{"2. types of the hook file?"}
    T -- yes --> S
    T -- "no, or it doesn't fit" --> K{"3. Known by frooky?"}
    K -- yes --> S
    K -- "no, or it doesn't fit" --> R["4. Rules of the language"]
    R --> S
```

## Examples

What the hook file says, and what the event then shows:

| Value                                             | Nothing                                                                 | `decoder` of the parameter                                                   | `types` of the hook file                                             |
| ------------------------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| **Java:** `byte[]`                                | Level 4: `"Hello frooky"`                                               | `hex`: `"0x48656c6c6f2066726f6f6b79"`                                        | `"byte[]": { decoder: hex }`: the same, for every `byte[]`           |
| **Java:** `Intent`                                | Level 3: `{ "action": "android.intent.action.VIEW", "data": ..., ... }` | `string`: `"Intent { act=android.intent.action.VIEW dat=... (has extras) }"` | `{ fields: [...] }` or `{ getters: [...] }`: only what you name      |
| **Native:** `flags` of `open`                     | Level 3: `["O_WRONLY", "O_CREAT", "O_TRUNC", "O_CLOEXEC"]`              | `hex`: `"0x80241"`                                                           | `int: [int, { decoder: hex }]`: `"0x80241"`, as for every `int`      |
| **Objective-C:** `NSData *`                       | Level 4: `"frooky"`                                                     | `hex`: `"0x66726f6f6b79"`                                                    | `NSData: { decoder: hex }`: the same, for every `NSData`             |
| **Swift:** `Foundation.Date`                      | Level 3: `"2001-01-01T00:00:00.000Z"`                                   | `hex` doesn't fit: a warning, and `"2001-01-01T00:00:00.000Z"`               | `{ decoder: hex }`: the same as for the parameter                    |
| **Swift:** an instance of the class `JSONEncoder` | Level 4: its address, `"0x10bca8a00"`                                   | `hashCode`: `"Foundation.JSONEncoder"` with its `hashCode`                   | `Foundation.JSONEncoder: { decoder: hashCode }`: the same everywhere |

A `decoder` counts for one value only. Here, the hook on `receiveData:` gets and returns the same `NSData`:

```yaml
hookCollections:
  - objcClass: MastgObjcTest
    hooks:
      - method: "-receiveData:"
        params:
          - ["NSData *", data, { decoder: hex }]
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
          - ["NSData *", data]
```

```json
{ "argsIn": [{ "type": "NSData *", "name": "data", "value": "0x66726f6f6b79" }], "returnValue": { "type": "id", "value": { "type": "NSData", "value": "0x66726f6f6b79" } } }
```

## Values Inside a Value

The elements of a list, the values of a map, the fields of an object or a struct, and what a pointer points to are values of their own: `types`, what frooky knows and the rules apply to them too.

- **A decoder that only fits the elements is used for them,** at any level. `decoder: hex` on a `List<byte[]>`, an `NSArray` or a `char **` shows each element as hex.
- **The keys of a map are names.** Nothing in the hook file changes them, also not `maxLength`, only the values. `decoder: hex` on an `NSDictionary` shows `{ "user": { "type": "NSString", "value": "0x61646d696e" } }`.
- **A field can have a decoder of its own,** e.g. in [`decoder: { fields: [[key, { decoder: hex }]] }`](./decoders.md#fields-choose-the-fields-to-show) or in the `fields` of a [struct](./decoders-native.md#structs). It is level 1 for this field, or level 3 for a field of a struct or a class that frooky knows.

## A Decoder That Doesn't Fit

frooky never drops a value because of its decoder. If a decoder doesn't fit the type, fails on the value, or doesn't exist for this kind of hook, frooky logs a warning, once per parameter or return value, and the next level decides:

```text
Decoder 'hex' doesn't fit Foundation.Date 'date'
```

If no level can read a value, it is shown as its address, or in Java as its class with a number that identifies the object, e.g. `com.example.LoginView@75da55a`. A value without either is `null`.

## Which Type Names Apply

An object can have several types. frooky looks for each of them in `types`, then for each of them in what it knows. **The closest type wins:**

| Hooks       | Type of the value                                                                       | Looked up in this order                                                                                    | Written in `types` as                                                                   |
| ----------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Java        | The class at runtime, not the declared one                                              | The class, its superclasses, its interfaces                                                                | `com.example.Session`, `Session` for the class in any package, `"byte[]"`               |
| Native      | The declared type, as a value has no type at runtime                                    | The declared name, then the types that it stands for, e.g. `GLfloat`, then `float`                         | `GLfloat`, `int`, `struct stat`. An entry for a struct applies to the pointer to it too |
| Objective-C | The class at runtime. A C value has its declared type, as in native hooks               | The class, its superclasses. A private class is found by its public one, e.g. `__NSCFString` by `NSString` | `NSData`, without the `*`                                                               |
| Swift       | The type in the method's symbol, or the one at runtime for a class, `Any` or a protocol | The type, and for a class its superclasses                                                                 | As in `params`: `Foundation.Data` or `Data`, `[UInt8]`, and `Array` for every array     |

- **Java:** a `String`, a number such as `Integer` and an array only have their own name, e.g. an entry for `java.lang.Object` or `java.lang.Number` doesn't apply to them.
- **Swift:** `Data` and `NSData` are two types, so each needs an entry of its own. `[UInt8]` is closer than `Array`.

## Settings

`maxLength`, `maxItems`, `maxDepth`, `byteFormat` and `slice` follow the same levels, but **each setting is looked up on its own.** A parameter with only `{ maxLength: 20 }` keeps the decoder from `types`, from frooky or from a rule. [Settings Precedence](./hook-files.md#settings-precedence) also has the settings of the hook, the collection and the file.

## The Rules of Each Language

Level 4 decides by what a value is, from top to bottom:

| Java                                                                           | Native                                                             | Objective-C                                                        | Swift                                                                |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------ | -------------------------------------------------------------------- |
| A number, a text or bytes: its value                                           | A number: its value                                                | A C value: as in native hooks                                      | A number, a text or bytes: its value                                 |
| A list, an array or a map: its elements                                        | A `char *` or UTF-16: its text                                     | `NSString`, `NSNumber`, `NSURL`, `NSData`: its value               | An array, a set or a dictionary: its elements                        |
| An enum: the name of its constant                                              | A buffer with a `slice`: its bytes, other pointers: their elements | `NSArray`, `NSSet`, `NSDictionary`: its elements                   | An enum: the name of its case, with its payload                      |
| An object of Android, Java or Kotlin with a `toString()` of its own: this text | A pointer to a known type: what it points to                       | A struct by value: its fields                                      | An Apple type that is an Objective-C class too, e.g. `URL`: its text |
| Any other object: its fields                                                   | A struct of `types`: its fields                                    | An object with a `-description` of its own: this text              | Any other struct or a tuple: its fields                              |
| An object with no fields, or more than 50: its class and a number              | Any other pointer: its address                                     | Any other object: its fields, or its class and a number as in Java | An instance of a class, or a function: its address                   |

The pages of the languages have the details: [Java](./decoders-java.md), [native](./decoders-native.md), [Objective-C](./decoders-objc.md), [Swift](./decoders-swift.md).

Levels 3 and 4 don't change the flow or the state of the app, see [Decoding Doesn't Change the App](./decoders-java.md#decoding-doesnt-change-the-app). Only a decoder that you name in levels 1 and 2 can run code of the app, e.g. `getters`. The one exception is an object of the app whose class has a `-description` of its own: Objective-C hooks call it, as by convention it only returns a text.

## Find Out Why

With `-v`, frooky logs which decoder a type gets, and from which level:

```text
Decoder for org.owasp.mastestapp.UserProfile: fields ('types' of the hook file: org.owasp.mastestapp.UserProfile)
Decoder for android.content.pm.LabeledIntent: fields (known by frooky: android.content.Intent)
Decoder for java.util.TreeMap: map (default)
```

`default` is a rule of level 4. A `decoder` of level 1 isn't logged, as it is in the hook file next to the value.

Examples: [Java](./examples/android/java/03_decoders/04_decoder_resolution.yaml), [native](./examples/android/native/03_decoders/11_types_with_settings.yaml), [Objective-C](./examples/ios/objc/03_decoders/05_types.yaml), [Swift](./examples/ios/swift/03_decoders/06_types.yaml)
