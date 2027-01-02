# Decoders for Swift Hooks (iOS, Preview)

> [!WARNING]
> Swift support is a [**preview**](../hook-declaration.md#swift-hooks-preview): expect missing or wrong values.

What is special about the values in [Swift hooks](../hook-declaration.md#swift-hooks-preview). What all languages share is in [Decoders](./README.md).

<!-- TOC -->

- [The Symbol of the Method Decides](#the-symbol-of-the-method-decides)
- [Structs, Enums and Tuples](#structs-enums-and-tuples)
- [Known Types](#known-types)
- [Objects and Fields](#objects-and-fields)
- [Pointers](#pointers)
- [Option Sets](#option-sets)

<!-- /TOC -->

## The Symbol of the Method Decides

The symbol of a Swift method has the types of its parameters and its return value, so you don't have to declare them. A type in `params` only [selects the overload](../hook-declaration.md#swift-types).

Where the method only says `Any`, a protocol or a generic parameter, the value says its type. For example, a method takes a `Shape`, which is a protocol, and the app passes a `Square`. The event then has the type of the value as [`objectClass`](../output.md#common-event-fields):

```json
{ "type": "MyApp.Shape", "name": "of", "objectClass": "MyApp.Square", "value": { "side": 3 } }
```

In a list, each value has a `type` of its own. An `[Any]` with the values `5` and `"a"` is:

```json
[
  { "type": "Swift.Int", "value": 5 },
  { "type": "Swift.String", "value": "a" }
]
```

## Structs, Enums and Tuples

Swift has more kinds of values than the other languages:

| Value         | In the event                                                          |
| ------------- | --------------------------------------------------------------------- |
| A struct      | Its fields: `{ "lowerBound": 1, "upperBound": 32 }`                   |
| An enum       | The name of its case: `"north"`, or with a payload `{ "ratio": 1.5 }` |
| A tuple       | A list, or an object if every element has a label                     |
| An `Optional` | The value in it, or `null`                                            |
| A closure     | The address of its code                                               |

A struct or an enum of the app is always decoded like this, also if it has a `description`.

See [`01_swift_types.yaml`](../examples/ios/swift/03_decoders/01_swift_types.yaml) and [`04_language_types.yaml`](../examples/ios/swift/03_decoders/04_language_types.yaml).

## Known Types

frooky knows the common types of Swift and Foundation. For example:

| Type                                                                                    | Decoded as                                                                                    |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `String`, `URL`, `UUID`                                                                 | Its text                                                                                      |
| `Data`, `[UInt8]`                                                                       | Text or hex, see [`byteFormat`](./settings.md#byteformat-choose-how-byte-buffers-are-decoded) |
| `Array`, `Set`, `Dictionary`                                                            | Its elements or entries                                                                       |
| `Date`                                                                                  | `"2026-12-06T10:00:00.000Z"`, in UTC                                                          |
| A digest of CryptoKit, e.g. `SHA256.Digest`                                             | Hex: `"0xe710c5b8..."`                                                                        |
| `__C.NSData` and other Objective-C classes, `SecKey` and other types of Core Foundation | As in [Objective-C hooks](./objc.md#known-types)                                              |

**Many types of Apple's are a class in Objective-C too,** e.g. `URL` and `UUID`. They are decoded by the text that this class gives.

**`Data` and `NSData` are two types,** so each needs an entry of its own in [`types`](./README.md#types-decode-all-values-of-a-type). For an `Optional` such as `Data?`, write the type that it wraps: `Data`.

**Other structs of Apple's** are decoded by their fields, also private ones, e.g. `{ "bitCount": 256 }` for a `CryptoKit.SymmetricKeySize`. The fields can differ between iOS versions.

See [`02_foundation_and_objc_types.yaml`](../examples/ios/swift/03_decoders/02_foundation_and_objc_types.yaml).

## Objects and Fields

An instance of a class is decoded by its `description` or `debugDescription`. If its class has none, you see the class and the address, e.g. `"MyApp.Session@0x283f2a0c0"`. A class that extends `NSObject` is only decoded by its text if it overrides `description`: a `debugDescription` isn't enough.

**To see what an instance holds, ask for its stored properties** with [`decoder: fields`](./named-decoders.md#fields-choose-the-fields-to-decode), or name the ones that matter:

```yaml
types:
  MyApp.Session: { decoder: fields } # { "token": "eyJhbGciOiJIUzI1NiJ9", "logins": 1 }
  MyApp.User: { decoder: { fields: [name] } }
```

- **All stored properties** are shown, also private and inherited ones. If frooky can't find the type of one, you see `[type not found, not decoded]`.
- **An instance in a property** is decoded like any other, so its class needs an entry in `types` too.

See [`08_fields.yaml`](../examples/ios/swift/03_decoders/08_fields.yaml).

## Pointers

A pointer doesn't say how much it points to. Without a [`slice`](./settings.md#slice-decode-only-the-part-with-the-data), you only see its address:

```yaml
params:
  - [UnsafeRawPointer, bytes, { slice: { length: count } }]
  - [Int, count]
```

- **`slice` works on** `UnsafePointer`, `UnsafeRawPointer` and their mutable forms, but not on an `OpaquePointer`. An `UnsafeBufferPointer` is a struct, so you see its address and size, but not the data.
- **In some methods, e.g. an `async` or a generic one,** the address of a typed pointer, e.g. an `UnsafePointer<Int>`, can be missing. You then see `"unknown address"`.

## Option Sets

An `OptionSet` written in Swift, e.g. `JSONEncoder.OutputFormatting`, is only a number at runtime. Give frooky the names:

| `decoder`                                          | In the event                      |
| -------------------------------------------------- | --------------------------------- |
| None                                               | `{ "rawValue": 3 }`               |
| `{ bitmask: { prettyPrinted: 1, sortedKeys: 2 } }` | `["prettyPrinted", "sortedKeys"]` |

A parameter or a return value that is an enum of Apple's from C, e.g. `URLRequest.CachePolicy`, has its names without a decoder, see [Apple's Enums](./named-decoders.md#ios-hooks-apples-enums). Inside another value, it is a number.
