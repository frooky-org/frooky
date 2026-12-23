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

A value's type is the one from the method's demangled symbol, specialized with the call's concrete runtime type arguments on generic methods, e.g. `Swift.String` or `Foundation.Data`; a type declared in `params` only [selects the overloads](./swift-hook-declaration.md#parameters-and-return-values). frooky decodes:

| Type                                                                                                                         | Decoded as                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `String`, `Character`                                                                                                        | The string, up to `maxLength` bytes. A string bridged from an `NSString` too.                                                                                                                                                                                                    |
| `Int`, `Int64`, `UInt`, `UInt64`                                                                                             | A decimal string, since a JSON number can't hold every 64-bit value                                                                                                                                                                                                              |
| `Int8`, `Int16`, `Int32`, `UInt8`, `UInt16`, `UInt32`, `Float`, `Double`, `CoreGraphics.CGFloat`                             | A number                                                                                                                                                                                                                                                                         |
| `Bool`                                                                                                                       | `true` or `false`                                                                                                                                                                                                                                                                |
| An Objective-C class, e.g. `__C.NSData`                                                                                      | As by the Objective-C decoders                                                                                                                                                                                                                                                   |
| A struct, also a generic one, e.g. `Swift.Range<Swift.Int>`                                                                  | An object of its fields by name, e.g. `{"lowerBound": "1", "upperBound": "32"}`                                                                                                                                                                                                  |
| A tuple                                                                                                                      | An array of its elements; an object if every element has a label                                                                                                                                                                                                                 |
| An enum                                                                                                                      | The name of its case, e.g. `"north"`; with a payload an object, e.g. `{"ratio": 1.5}`                                                                                                                                                                                            |
| An `Optional`                                                                                                                | `null` for `nil`, else the value                                                                                                                                                                                                                                                 |
| `Array`, `ContiguousArray`, `Set`                                                                                            | An array of its elements, up to `maxItems`, except a `[UInt8]`; one bridged from an `NSArray` or `NSSet` as by the Objective-C decoders                                                                                                                                          |
| `Dictionary`                                                                                                                 | An object of its values, up to `maxItems`, with the text of each key. The keys are names, which nothing in the hook file changes. One bridged from an `NSDictionary` as by the Objective-C decoders                                                                              |
| `[UInt8]`, `ContiguousArray<UInt8>`                                                                                          | The byte arrays of Swift: as a `Data`, up to `maxLength` bytes                                                                                                                                                                                                                   |
| `Foundation.Data`                                                                                                            | Printable UTF-8 text, else hex ([`byteFormat`](./decoders.md#byteformat-choose-how-byte-buffers-are-decoded)), e.g. `"frooky"` or `"0x00ff41"`                                                                                                                                   |
| `Foundation.Date`                                                                                                            | ISO 8601, e.g. `"2026-12-06T10:00:00.000Z"`                                                                                                                                                                                                                                      |
| `Foundation.URL`, `Foundation.UUID` and other Apple types that are a class in Objective-C too                                | By the text of the Objective-C object, e.g. a URL as its absolute string                                                                                                                                                                                                         |
| Another struct or enum of Apple's frameworks that isn't `@frozen`, e.g. `Calendar.Component` or `CryptoKit.SymmetricKeySize` | As a struct or enum of the app, by the fields and cases its metadata gives at run time, e.g. `"day"` or `{"bitCount": "256"}`. Their fields are private to the framework and may differ between iOS versions; a framework without reflection metadata gives the value's address. |
| `Any`, a protocol (`any P`) or a generic parameter (`T`)                                                                     | The value by its type at runtime, also inside another value, e.g. in a `[String: Any]`                                                                                                                                                                                           |
| An option set, enum or typed constant imported from C, e.g. `__C.NSDataWritingOptions` or `__C.NSURLResourceKey`             | An enum or option set of Apple's by its [names](./decoders.md#ios-hooks-apples-enums), any other by its raw value: a 64-bit integer as a decimal string, an object constant as by the Objective-C decoders                                                                       |
| An instance of a class                                                                                                       | Its `description` or `debugDescription` if the class has one, otherwise [its fields](#instances-of-a-class)                                                                                                                                                                      |
| `UnsafePointer`, `UnsafeRawPointer`, `OpaquePointer` and the like                                                            | The address. A pointer in an argument of an `async` or generic function can be `"unknown address"`                                                                                                                                                                               |
| Any other type                                                                                                               | The address of the value, e.g. of a closure's code                                                                                                                                                                                                                               |

Nested values count against `maxDepth`, and the elements of a tuple against `maxItems`.

A value in `Any` or in a protocol, and an instance of a subclass of the declared class, has its type in the value, as in Java. An `[Any]` with the values `5` and `"a"` is:

```json
[{ "type": "Swift.Int", "value": "5" }, { "type": "Swift.String", "value": "a" }]
```

A method whose signature or type layout cannot be lowered by the Swift bridge is skipped with a warning when frooky installs its hook (see [Limitations](./swift-hook-declaration.md#limitations)).

### Instances of a Class

An instance is shown by the text of its `description` or `debugDescription` if its class is a `CustomStringConvertible` or `CustomDebugStringConvertible`. Otherwise by its fields, as in Java and Objective-C:

```json
{ "type": "MyApp.Session", "name": "session", "value": { "token": "eyJhbGciOiJIUzI1NiJ9", "logins": "1" } }
```

- **The fields** are the stored properties, also private ones and those of the superclasses. Reading them runs no code. One that is `nil` is left out, unless you choose the fields with a `decoder`.
- **An object in an object in an object** is only shown by its class and a number that identifies it, e.g. `MyApp.Session@1dfddb1`, as is one with more than 50 fields or none.
- **An object that a field doesn't keep alive,** i.e. `unowned(unsafe)` or in an `Unmanaged<T>`, is shown by its address if it is gone.
- **A struct or an enum** is always shown by its fields or its case, also if it has a `description`.

## Decoders for Swift Values

| Decoder    | Fits                                                                                                                                                                                                                  |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `string`   | A `Data`, a `[UInt8]`, a `String`, a `Character` or a number as text, a type that is a class in Objective-C too, e.g. `URL`, by its text, and an instance of a class by its `description`, or its name if it has none |
| `hex`      | A `Data`, a `[UInt8]`, the UTF-8 bytes of a `String` or a `Character`, a number or an `OptionSet` by its bits                                                                                                         |
| `base64`   | A `String`, a `Character`, a `Data` or a `[UInt8]` with base64 text                                                                                                                                                   |
| `sha256`   | A `Data`, a `[UInt8]` or a `String`                                                                                                                                                                                   |
| `constant` | A Swift integer, an imported C enum or the `rawValue` of a struct, e.g. `{ constant: { open: 1 } }`                                                                                                                   |
| `bitmask`  | A Swift integer, an imported C option set or the `rawValue` of an `OptionSet`, e.g. `{ bitmask: { read: 1 } }`                                                                                                        |
| `fields`   | A struct or an instance of a class: its stored fields, or those that you name, e.g. `{ fields: [token] }`. Reading a field runs no code                                                                               |
| `call`     | A type that is a class in Objective-C too, e.g. `{ call: [host, path] }` for a `URL`, and methods marked with `@objc`. **It runs code of the app**, see [the warning](./decoders.md#call-call-methods-of-an-object)   |
| `elements` | A collection. It is shown by its elements without a decoder too                                                                                                                                                       |
| `hashCode` | An instance of a class: its class, with the `hashCode` of the events about it                                                                                                                                         |

- **Any other combination,** e.g. `string` on a struct or `hashCode` on a `String`, doesn't fit: frooky logs a warning and shows the value as without a decoder.
- **On a collection,** a decoder for one value applies to its elements: `hex` on an `[Int32]` shows each number as hex. A `[UInt8]` is one buffer: `hex` and `sha256` take all of its bytes, and `elements` shows them one by one.
- **On an `Optional`,** a generic parameter or `Any`, a decoder gets the value inside it.
- **An Objective-C object** has the [decoders of Objective-C hooks](./decoders-objc.md#decoders-for-objects).

[Shared Decoders](./decoders.md#shared-decoders) describes each decoder.

An `OptionSet` written in Swift, e.g. `JSONEncoder.OutputFormatting` or one of the app's own, is a struct whose only field is an integer named `rawValue`. Without a decoder it is shown as that struct, e.g. `{ "rawValue": "3" }`, and with `decoder: { bitmask: { prettyPrinted: 1, sortedKeys: 2 } }` as `["prettyPrinted", "sortedKeys"]`. Its names and values come from the hook file. An enum or option set imported from C, e.g. `URLRequest.CachePolicy`, is shown by name without a decoder, see [Apple's Enums](./decoders.md#ios-hooks-apples-enums).

See [`03_custom_decoders.yaml`](./examples/ios/swift/03_decoders/03_custom_decoders.yaml).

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
