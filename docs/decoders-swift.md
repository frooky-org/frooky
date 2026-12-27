# Decoders for Swift Hooks (iOS, Preview)

> [!WARNING]
> Swift support is a [**preview**](./swift-hook-declaration.md): expect missing or wrong values.

How frooky decodes the parameters and return values of [Swift hooks](./swift-hook-declaration.md). [Decoders](./decoders.md) describes the settings and the decoders that all hooks share, and [How frooky Picks a Decoder](./decoder-resolution.md) which one a value gets.

<!-- TOC -->

- [What frooky Shows](#what-frooky-shows)
  - [Instances of a Class](#instances-of-a-class)
- [Decoders for Swift Values](#decoders-for-swift-values)
- [Own Types](#own-types)

<!-- /TOC -->

## What frooky Shows

frooky takes the type of a value from the method's symbol, e.g. `Swift.String` or `Foundation.Data`. In a generic method, it is the type that the call uses. A type in `params` only [selects the overloads](./swift-hook-declaration.md#parameters-and-return-values).

**Numbers, text and bytes:**

| Type                                                    | Shown as                                                                                                                                                                   |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `String`, `Character`                                   | The text, up to `maxLength` characters                                                                                                                                     |
| `Int`, `UInt`, `Int8` to `Int128`, `UInt8` to `UInt128` | A number, or beyond 2^53 a [decimal string](./output.md#numbers-and-null)                                                                                                  |
| `Float`, `Double`, `CoreGraphics.CGFloat`               | A number                                                                                                                                                                   |
| `Bool`                                                  | `true` or `false`                                                                                                                                                          |
| `Foundation.Data`, `[UInt8]`, `ContiguousArray<UInt8>`  | Printable UTF-8 text, else hex, e.g. `"frooky"` or `"0x00ff41"`, up to `maxLength` bytes, see [`byteFormat`](./decoders.md#byteformat-choose-how-byte-buffers-are-decoded) |
| `Foundation.Date`                                       | ISO 8601, e.g. `"2026-12-06T10:00:00.000Z"`                                                                                                                                |

**Collections, structs and enums:**

| Type                                                        | Shown as                                                                                 |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `Array`, `ContiguousArray`, `Set`                           | An array of its elements, up to `maxItems`                                               |
| `Dictionary`                                                | An object of its values, up to `maxItems`, with the text of each key                     |
| `Optional`                                                  | `null` for `nil`, else the value                                                         |
| A tuple                                                     | An array of its elements, or an object if every element has a label                      |
| A struct, also a generic one, e.g. `Swift.Range<Swift.Int>` | An object of its fields, e.g. `{"lowerBound": 1, "upperBound": 32}`                      |
| An enum                                                     | The name of its case, e.g. `"north"`, or with a payload an object, e.g. `{"ratio": 1.5}` |

**Classes, types of Apple and pointers:**

| Type                                                                                                   | Shown as                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| An instance of a class                                                                                 | Its `description` or `debugDescription`, otherwise [its fields](#instances-of-a-class)                                                                                                                                   |
| `Any`, a protocol (`any P`) or a generic parameter (`T`)                                               | The value by its type at runtime, also inside another value, e.g. in a `[String: Any]`                                                                                                                                   |
| An Objective-C class, e.g. `__C.NSData`, or an object of Core Foundation, e.g. `__C.SecCertificateRef` | As in [Objective-C hooks](./decoders-objc.md#objects)                                                                                                                                                                    |
| `Foundation.URL`, `Foundation.UUID` and other Apple types that are a class in Objective-C too          | The text of the Objective-C object, e.g. the absolute string of a URL                                                                                                                                                    |
| An enum or option set imported from C, e.g. `__C.NSDataWritingOptions`                                 | Its [names](./decoders.md#ios-hooks-apples-enums) if it is one of Apple's, otherwise its raw value                                                                                                                       |
| A typed constant imported from C, e.g. `__C.NSURLResourceKey`                                          | As in Objective-C hooks if it is an object, otherwise its raw value                                                                                                                                                      |
| Another struct or enum of Apple's frameworks, e.g. `Calendar.Component`                                | By its fields or cases, e.g. `"day"`, see below                                                                                                                                                                          |
| `UnsafePointer`, `UnsafeRawPointer`, `OpaquePointer` and the like                                      | The address. In an `async` or generic function, it can be `"unknown address"`. With a [`slice`](./decoders.md#slice-decode-only-the-part-with-the-data), what it points to: bytes as text or hex, other values as a list |
| Any other type, e.g. a closure                                                                         | The address of the value                                                                                                                                                                                                 |

- **A collection or a string that Objective-C code made,** e.g. an `NSArray` or an `NSString`, is shown as in Objective-C hooks.
- **The structs and enums of Apple's frameworks that aren't `@frozen`** are shown by what the framework says about them at runtime, e.g. `{"bitCount": 256}` for a `CryptoKit.SymmetricKeySize`. These fields are private and can differ between iOS versions. If the framework says nothing, frooky shows the address.

Nested values count against `maxDepth`, and the elements of a tuple against `maxItems`.

A value in `Any` or in a protocol, and an instance of a subclass of the declared class, has its type in the value, as in Java. An `[Any]` with the values `5` and `"a"` is:

```json
[{ "type": "Swift.Int", "value": 5 }, { "type": "Swift.String", "value": "a" }]
```

If `frida-swift-bridge` doesn't support a type in the signature of a method, frooky skips its hook with a warning, see [Limitations](./swift-hook-declaration.md#limitations).

### Instances of a Class

An instance is shown by the text of its `description` or `debugDescription` if its class is a `CustomStringConvertible` or `CustomDebugStringConvertible`. Otherwise by its fields, as in Java and Objective-C:

```json
{ "type": "MyApp.Session", "name": "session", "value": { "token": "eyJhbGciOiJIUzI1NiJ9", "logins": 1 } }
```

- **The fields** are the stored properties, also private ones and those of the superclasses. Reading them runs no code.
- **Limits:** two levels of objects, 50 fields, and no field that is `nil`, see [The Rules of Each Language](./decoder-resolution.md#the-rules-of-each-language).
- **An object that a field doesn't keep alive,** i.e. `unowned(unsafe)` or in an `Unmanaged<T>`, is shown by its address if it is gone.
- **A struct or an enum** is always shown by its fields or its case, also if it has a `description`.

## Decoders for Swift Values

| Decoder    | Fits                                                                                                                                                                                                                  |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `string`   | A `Data`, a `[UInt8]`, a `String`, a `Character` or a number as text, a type that is a class in Objective-C too, e.g. `URL`, by its text, and an instance of a class by its `description`, or its name if it has none |
| `hex`      | A `Data`, a `[UInt8]`, the UTF-8 bytes of a `String` or a `Character`, a number or an `OptionSet` by its bits                                                                                                         |
| `base64`   | A `String`, a `Character`, a `Data` or a `[UInt8]` with base64 text                                                                                                                                                   |
| `sha256`   | A `Data`, a `[UInt8]`, a `String` or a `Character`                                                                                                                                                                    |
| `constant` | A Swift integer, an imported C enum or the `rawValue` of a struct, e.g. `{ constant: { open: 1 } }`                                                                                                                   |
| `bitmask`  | A Swift integer, an imported C option set or the `rawValue` of an `OptionSet`, e.g. `{ bitmask: { read: 1 } }`                                                                                                        |
| `fields`   | A struct or an instance of a class: its stored fields, or those that you name, e.g. `{ fields: [token] }`. Reading a field runs no code                                                                               |
| `call`     | A type that is a class in Objective-C too, e.g. `{ call: [host, path] }` for a `URL`, and methods marked with `@objc`. **It runs code of the app**, see [the warning](./decoders.md#call-call-methods-of-an-object)   |
| `elements` | A collection. It is shown by its elements without a decoder too                                                                                                                                                       |

- **Any other combination,** e.g. `string` on a struct or `fields` on a `String`, doesn't fit: frooky logs a warning and shows the value as without a decoder.
- **On a collection,** a decoder for one value applies to its elements: `hex` on an `[Int32]` shows each number as hex. A `[UInt8]` is one buffer: `hex` and `sha256` take all of its bytes, and `elements` shows them one by one.
- **On an `Optional`,** a generic parameter or `Any`, a decoder gets the value inside it.
- **An Objective-C object** has the [decoders of Objective-C hooks](./decoders-objc.md#decoders-for-objects).

[Built-in Decoders](./decoders.md#built-in-decoders) describes each decoder.

**An `OptionSet` written in Swift,** e.g. `JSONEncoder.OutputFormatting` or one of the app's own, is a struct with an integer named `rawValue`. Its names have to come from the hook file:

| `decoder`                                          | Shown as                          |
| -------------------------------------------------- | --------------------------------- |
| None                                               | `{ "rawValue": 3 }`               |
| `{ bitmask: { prettyPrinted: 1, sortedKeys: 2 } }` | `["prettyPrinted", "sortedKeys"]` |

An enum or option set imported from C, e.g. `URLRequest.CachePolicy`, needs no decoder, see [Apple's Enums](./decoders.md#ios-hooks-apples-enums).

See [`03_custom_decoders.yaml`](./examples/ios/swift/03_decoders/03_custom_decoders.yaml), [`07_call.yaml`](./examples/ios/swift/03_decoders/07_call.yaml) and [`08_fields.yaml`](./examples/ios/swift/03_decoders/08_fields.yaml).

## Own Types

[`types`](./decoders.md#types-decode-all-values-of-a-type) at the top of the hook file says how all values of a type are shown, wherever they are: as a parameter, as a return value or in another value.

```yaml
types:
  Foundation.Data: { decoder: hex }
  MyApp.Session: { decoder: { fields: [token] } }     # only this field
```

| Type                        | Applies to                                                                          |
| --------------------------- | ----------------------------------------------------------------------------------- |
| `Foundation.Data` or `Data` | The type, with or without its module                                                |
| `MyApp.Session`             | A class and its subclasses, also of a value that is declared as `Any` or a protocol |
| `Array`                     | Every array                                                                         |
| `[UInt8]` or `Array<UInt8>` | The arrays of these elements                                                        |
| `NSData`                    | The Objective-C class. It isn't the type `Data`, which needs an entry of its own    |

An `Optional` has no entry of its own: the one of the type in it applies.

See [`06_types.yaml`](./examples/ios/swift/03_decoders/06_types.yaml).
