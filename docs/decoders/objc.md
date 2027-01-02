# Decoders for Objective-C Hooks (iOS)

What is special about the values in [Objective-C hooks](../hook-declaration.md#objective-c-hooks). What all languages share is in [Decoders](./README.md).

<!-- TOC -->

- [The Class at Runtime Decides](#the-class-at-runtime-decides)
- [Known Types](#known-types)
  - [Text Fields](#text-fields)
- [Objects and Fields](#objects-and-fields)
- [Structs](#structs)

<!-- /TOC -->

## The Class at Runtime Decides

frooky decodes an object by the class that it has at runtime. A method only says that it takes an object (`id`), not which one. So the name of the method is enough:

```yaml
objcClass: NSUserDefaults
hooks:
  - "-setObject:forKey:"
```

In the event, each object has the `type` that the method declares, and as [`objectClass`](../output.md#common-event-fields) the class that it really has:

```json
{
  "argsIn": [
    { "type": "id", "objectClass": "NSString", "value": "alice" },
    { "type": "id", "objectClass": "NSString", "value": "username" }
  ]
}
```

An `NSString *` has no `objectClass`, as the declared type says the class already. A private class has the name of its public superclass, so you see `NSString` and not `__NSCFString`.

You don't have to declare the types of objects. **Declare a type in `params` for these values,** as the method doesn't say what they are. The name of the type is enough, because frooky knows what it means:

| Value                        | Declare, e.g.         | How frooky knows it                                                                                                                 | Without it |
| ---------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| An enum of Apple's           | `[LAPolicy, policy]`  | It looks the name up in a table with all names and values, [generated from the iOS SDK](./named-decoders.md#ios-hooks-apples-enums) | A number   |
| A pointer to a struct        | `[CGRect *, frame]`   | It has a table with the fields of [common structs](./native.md#known-structs). Declare others in `types`                            | An address |
| An object of Core Foundation | `[CFStringRef, name]` | Every name like `CF...Ref` or `Sec...Ref` is an object of Objective-C at runtime, which has a class                                 | An address |

`returns` can't declare a type, so a returned object of Core Foundation or a pointer to a struct is always an address. For a returned enum, name it in a decoder: `returns: { decoder: { constant: { enum: LABiometryType } } }`.

**C values** such as `int`, `NSInteger` or `const char *` are decoded as in [native hooks](./native.md), with all the decoders and settings that they have there, except [`errno`](./settings.md#errno-add-the-error-code-of-a-failed-call).

**Other types of Objective-C:** a `SEL` or a `Class` is decoded as its name, and a block as its address. What is passed to the block when it is called, e.g. whether the user was authenticated, isn't recorded. An `NSError **` is decoded as the error that it points to, so declare it with [`direction: out`](./settings.md#direction-declare-the-time-of-decoding).

## Known Types

frooky knows the common classes of Foundation, and some of UIKit and Security. For example:

| Type                      | Decoded as                                                                                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NSString`, `NSURL`       | Its text                                                                                                                                              |
| `NSData`                  | Text or hex, see [`byteFormat`](./settings.md#byteformat-choose-how-byte-buffers-are-decoded)                                                         |
| `NSNumber`, `NSNull`      | A number, `true` or `false`, and `null`. An `NSDecimalNumber` is a text, which keeps all its digits                                                   |
| `NSArray`, `NSDictionary` | Its elements or entries                                                                                                                               |
| `NSDate`                  | `"2026-12-23T09:50:00.000Z"`, in UTC                                                                                                                  |
| `UITextField`             | What the user has entered, see [Text Fields](#text-fields)                                                                                            |
| `SecCertificateRef`       | Subject, issuer, validity, public key, SHA-256 fingerprint, ... See [`10_certificates.yaml`](../examples/ios/native/03_decoders/10_certificates.yaml) |

Most of them are in [`objcRegistry.ts`](../../frooky/agent/src/ios/objc/decoders/framework/objcRegistry.ts).

**A known type also applies to its subclasses.** At runtime, an `NSString` is often of a private class such as `__NSCFString`. frooky decodes it like an `NSString`, and also calls it `NSString` in the event.

**A collection class of the app** is the exception, as frooky would have to run code of the app to read its elements. It is decoded like any [other object](#objects-and-fields). [`elements`](./named-decoders.md#elements-decode-each-element) shows its elements anyway.

See [`01_objc_types.yaml`](../examples/ios/objc/03_decoders/01_objc_types.yaml).

### Text Fields

A `UITextField` or a `UITextView` is decoded as what the user has entered, also behind a `TextField` of SwiftUI:

```json
{
  "text": "secret",
  "placeholder": "Password",
  "accessibilityIdentifier": "login.password",
  "isSecureTextEntry": true
}
```

If the hook doesn't run on the main thread, or if the app has replaced one of these getters, you see the `-description` instead. It only has the first and the last character of the text. For a replaced getter on the main thread, [`decoder: { call: text }`](./named-decoders.md#call-call-methods-of-an-object) shows the text, as it also runs code of the app.

## Objects and Fields

There is no known type for most classes, e.g. those of the app. frooky decodes such an object by its `-description`:

| Decoded by            | If                                                                                               | Example                                                            |
| --------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| Its `-description`    | Its class has one of its own, or inherits it from a class other than `NSObject`                  | `"<NSURLRequest: 0x13e5cf100> { URL: https://example.org/login }"` |
| Its class and address | There is only the `-description` of `NSObject`, which says nothing but the class and the address | `"MyApp.Session@0x13e568380"`                                      |

**To see what an object holds, ask for its fields** with [`decoder: fields`](./named-decoders.md#fields-choose-the-fields-to-decode), at the value or in `types`:

```yaml
types:
  MyApp.Session: { decoder: fields } # { "_token": "eyJhbGciOi...", "_user": "MyApp.User@0x13e5681f0" }
  MyApp.User: { decoder: { fields: [_name] } } # also the `_user` of the Session: { "_name": "alice" }
```

- **The fields are the instance variables,** also those of the superclasses. The one of a `@property` starts with a `_`, so you write `fields: [_token]` in a hook file.
- **Bit fields, unions, vectors and C++ classes,** e.g. a `std::string`, can't be decoded. You see that the object has such a field, but not its value: `"_mode": "[union Mode not decoded]"`.
- **An object in a field** is decoded like any other, so its class needs an entry in `types` too.
- **Apple's own classes** don't always store what their fields say, e.g. an `NSURL`, so `fields` can show wrong values. Use [`call`](./named-decoders.md#call-call-methods-of-an-object) for them, e.g. `{ call: [host, path] }`.

A class written in Swift is decoded as in a [Swift hook](./swift.md#objects-and-fields).

See [`07_fields.yaml`](../examples/ios/objc/03_decoders/07_fields.yaml).

## Structs

Objective-C methods can pass a struct by value. It is decoded as its fields:

```json
{
  "type": "struct CGRect",
  "value": {
    "origin": { "x": 1, "y": 2 },
    "size": { "width": 3, "height": 4 }
  }
}
```

```json
{ "type": "struct _NSRange", "value": { "location": 7, "length": 5 } }
```

- **A struct that frooky doesn't know,** e.g. one of the app, is a list of its values, e.g. `[1, 2.5]`, as the method doesn't have the names of the fields. Name them in `types`: `struct Pair: { fields: [[double, left], [double, right]] }`, see [Structs](./native.md#structs) in native hooks.
- **Unions, bit fields, vectors and C++ classes** can't be decoded. You see e.g. `[union Value not decoded]`, also for all arguments after them.

See [`03_structs.yaml`](../examples/ios/objc/03_decoders/03_structs.yaml).
