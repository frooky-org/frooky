# Decoders for Objective-C Hooks (iOS)

How frooky shows the parameters and return values of [Objective-C methods](./objc-hook-declaration.md). [Decoders](./decoders.md) describes the settings and the decoders that all hooks share, and [How frooky Picks a Decoder](./decoder-resolution.md) which one a value gets.

<!-- TOC -->

- [What frooky Shows](#what-frooky-shows)
- [Objects](#objects)
  - [Fields of an Object](#fields-of-an-object)
  - [Text Fields](#text-fields)
  - [Certificates](#certificates)
- [Decoders for Objects](#decoders-for-objects)
- [Own Classes](#own-classes)
- [Structs](#structs)

<!-- /TOC -->

## What frooky Shows

The type of a value is the one declared in `params`, else the one from the method's type encoding. The encoding usually only says that a value is an object, so without `params` the event has `id` and not `NSString *`, and `id *` and not `NSError **`:

| Value                                                                                          | Shown as                                                                                                                |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| A C value, e.g. `int`, `BOOL`, `NSInteger`, `CGFloat`, `const char *` or a pointer to a struct | As in a [native hook](./decoders-native.md), with every native decoder and setting, e.g. `slice` or `decoder: constant` |
| An object                                                                                      | By its class at runtime, see [Objects](#objects)                                                                        |
| `NSError **` and other pointers to objects                                                     | The object that it points to, e.g. the error of an `out` parameter                                                      |
| A selector (`SEL`) or a class (`Class`)                                                        | Its name, e.g. `setObject:forKey:`                                                                                      |
| A block                                                                                        | Its address                                                                                                             |
| A struct passed or returned by value, e.g. `CGRect`                                            | Its fields, see [Structs](#structs)                                                                                     |

- `nil` and NULL are `null`.
- An address that isn't one of an object is shown as it is, e.g. of a `sqlite3 *`, or of an `NSError *` that the caller didn't initialize and the method didn't set.
- Foundation's names are read as their C types, e.g. `NSInteger` as `long`, `NSUInteger` as `unsigned long`, `CGFloat` as `double` and `BOOL` as `bool`.
- A parameter declared as an enum of Apple's, e.g. `[LAPolicy, policy]`, is shown by name without a decoder, see [Apple's Enums](./decoders.md#ios-hooks-apples-enums).

## Objects

The declared type of an object says little (`id`, or `NSArray *` for any array), so frooky decodes an object by its class:

| Class                                            | Shown as                                                                                                                               |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `NSString`                                       | The string, up to `maxLength` characters                                                                                               |
| `NSData`                                         | Printable UTF-8 text, else hex ([`byteFormat`](./decoders.md#byteformat-choose-how-byte-buffers-are-decoded)), up to `maxLength` bytes |
| `NSNumber`                                       | A number, or `true`/`false` for a boolean; an integer beyond 2^53 as a decimal string                                                  |
| `NSDecimalNumber`                                | Its decimal string, with every digit, e.g. `"3.141592653589793238462643383"`                                                           |
| `NSArray`, `NSOrderedSet`, `NSSet`               | A list of its elements, up to `maxItems` and `maxDepth` deep                                                                           |
| `NSDictionary`                                   | An object of its values, with the text of each key                                                                                     |
| `NSURL`                                          | Its absolute string, up to `maxLength` characters                                                                                      |
| `NSDate`                                         | The time in UTC, e.g. `"2026-12-23T09:50:00.000Z"`                                                                                     |
| `NSNull`                                         | `null`                                                                                                                                 |
| `SecCertificateRef`, also in an `NSArray`        | The fields of the certificate, see [Certificates](#certificates)                                                                       |
| `UITextField`                                    | `text`, `placeholder`, `accessibilityIdentifier` and `isSecureTextEntry`, see [Text Fields](#text-fields)                              |
| `UITextView`                                     | `text`, `accessibilityIdentifier` and `isSecureTextEntry`, see [Text Fields](#text-fields)                                             |
| Any other class with a `-description` of its own | This text, up to `maxLength` characters                                                                                                |
| Any other class                                  | Its [fields](#fields-of-an-object)                                                                                                     |

- A subclass is decoded like its public class, e.g. `__NSCFString` like `NSString`, and `type` names the public class.
- An object of another class than the declared one has its class in the value, as in Java: an `NSString` that is declared as `id` or `NSObject *` is `{ "type": "NSString", "value": "abc" }`. A subclass that is shown like its public class doesn't count as another one: an `NSMutableArray` that is declared as `NSArray *` is only the list.

### Fields of an Object

An object whose class has no `-description` of its own is shown by its fields, as in Java:

```json
{ "type": "Session *", "name": "session", "value": { "_token": "eyJhbGciOiJIUzI1NiJ9", "_userId": "42", "_user": { "_name": "alice" } } }
```

- **The names are those of the instance variables.** The one of a `@property` starts with a `_`. Those of the superclasses are shown too.
- **Limits:** two levels of objects, 50 fields, and no field that is `nil` or NULL, see [The Rules of Each Language](./decoder-resolution.md#the-rules-of-each-language).
- **Reading a field runs no code.** The objects in the fields are shown like any other, so one of them can have a `-description`.
- **A class written in Swift** is shown as in a [Swift hook](./decoders-swift.md#instances-of-a-class) (preview): by its `description` or `debugDescription`, otherwise by its fields. A type of Swift in [`types`](./decoders.md#types-decode-all-values-of-a-type), e.g. `Swift.Int`, applies to the values in them.
- **frooky leaves out** unions, bit fields and C++ classes.

[`decoder: { fields: [...] }`](./decoders.md#fields-choose-the-fields-to-show) shows the fields that you name, also of an object with a `-description`. `decoder: string` shows the `-description` of every object.

See [`07_fields.yaml`](./examples/ios/objc/03_decoders/07_fields.yaml).

### Text Fields

A `UITextField` or a `UITextView` is shown by what the user has entered, also of a subclass such as the `SwiftUI.UIKitTextField` behind a `TextField` of SwiftUI:

```json
{ "text": "secret", "placeholder": "Password", "accessibilityIdentifier": "login.password", "isSecureTextEntry": true }
```

The values come from getters of UIKit. In these cases frooky shows the `-description` instead, which has only the first and the last character of the text:

- **The hook runs outside the main thread,** where UIKit doesn't allow these calls.
- **The app has replaced one of the getters,** `-forwardingTargetForSelector:` or `-respondsToSelector:`, in a subclass or by swizzling: frooky doesn't run this code on its own. [`decoder: call`](./decoders.md#call-call-methods-of-an-object) does.

### Certificates

A `SecCertificateRef` (`SecCertificate` in Swift) is shown by its fields, with the names that an `X509Certificate` has in Java hooks:

```json
{
  "subject": "O=frooky, CN=frooky.test",
  "issuer": "O=frooky, CN=frooky.test",
  "serialNumber": "0x1a2b3c",
  "notBefore": "2026-09-30T23:29:39.000Z",
  "notAfter": "2036-09-27T23:29:39.000Z",
  "signatureAlgorithm": "SHA256withECDSA",
  "publicKey": { "algorithm": "EC", "format": "X.509", "encoded": "0x3059..." },
  "subjectAlternativeNames": [[2, "frooky.test"], [7, "10.0.0.1"]],
  "sha256": "53d38f26714c02ee455115c7b4c610e8978e0b70865039bac08a1e007d4a14cd"
}
```

- **It works in every kind of hook on iOS,** also in the `CFArrayRef` of a `SecTrustSetAnchorCertificates`.
- **An alternative name** has the number of its type in [RFC 5280](https://www.rfc-editor.org/rfc/rfc5280#section-4.2.1.6), e.g. 2 for a DNS name and 7 for an IP address. Without any, the list is `null`.
- **`sha256`** is the checksum of the certificate. `decoder: hex` shows its bytes as DER, and `decoder: string` its `-description`.

See [`10_certificates.yaml`](./examples/ios/native/03_decoders/10_certificates.yaml).

## Decoders for Objects

| Decoder               | Fits                                                                                                                                                                               |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `string`              | An `NSData` as text, an `NSURL` by its absolute string, an `NSDate` by its time, and any other object by its `-description`                                                        |
| `hex`                 | An `NSData`, the UTF-8 bytes of an `NSString`, a `SecCertificateRef` as DER, and an `NSNumber` by the bits of its type                                                             |
| `base64`              | An `NSString` or an `NSData`, and any other object by its `-description`                                                                                                           |
| `sha256`              | An `NSData`, an `NSString` or a `SecCertificateRef`                                                                                                                                |
| `constant`, `bitmask` | An `NSNumber`                                                                                                                                                                      |
| `fields`              | Any object with [fields](#fields-of-an-object) that frooky can read                                                                                                                |
| `elements`            | A collection. It is shown by its elements without a decoder too                                                                                                                    |
| `objectId`            | Any object with an address of its own: its class, with the `objectId` of the events about it                                                                                       |
| `call`                | An object: what the methods that you name return, e.g. `{ call: [HTTPMethod, URL] }`. **It runs code of the app**, see [the warning](./decoders.md#call-call-methods-of-an-object) |

On a collection, `hex`, `sha256`, `constant` and `bitmask` apply to its elements: `hex` on an `NSDictionary` shows the bytes of its values. `string` and `base64` take the `-description` of the whole collection, so use [`types`](#own-classes) to decode each text in it, e.g. `NSString: { decoder: base64 }`. [Built-in Decoders](./decoders.md#built-in-decoders) describes each of them.

`call` also resolves protocol getters that a class forwards at runtime, such as `UITextInputTraits` on `UITextField` and `UITextView`:

```yaml
types:
  UITextField:
    decoder:
      call:
        - isSecureTextEntry
        - [autocorrectionType, { decoder: { constant: { enum: UITextAutocorrectionType } } }]

hookCollections:
  - objcClass: LoginViewController # the delegate of the text field
    hooks:
      - method: "-textFieldDidEndEditing:"
        params: [[UITextField *, textField]]
```

```json
{ "isSecureTextEntry": true, "autocorrectionType": "UITextAutocorrectionTypeNo" }
```

If an instance does not implement an `@optional` protocol method, frooky omits that entry.

See [`02_custom_decoders.yaml`](./examples/ios/objc/03_decoders/02_custom_decoders.yaml).

## Own Classes

[`types`](./decoders.md#types-decode-all-values-of-a-type) at the top of the hook file says how all objects of a class are shown, wherever they are: as a parameter, as a return value or in a collection.

```yaml
types:
  NSData: { decoder: hex }

hookCollections:
  - objcClass: MastgObjcTest
    hooks:
      - "-receiveData:"
```

- The name is the one of the class, without a `*`. It also applies to the subclasses, and the closest class wins.
- A class written in Swift has the name of its module too, e.g. `MyApp.Credentials`, or only `Credentials`. A nested one has the names around it, e.g. `MyApp.WebView.Coordinator`, or only `Coordinator`.
- C types and structs are written as in [native hooks](./decoders-native.md#own-type-names).

See [`05_types.yaml`](./examples/ios/objc/03_decoders/05_types.yaml).

## Structs

A struct passed or returned by value is decoded field by field:

```json
{ "type": "struct CGRect", "value": { "origin": { "x": 1, "y": 2 }, "size": { "width": 3, "height": 4 } } }
{ "type": "struct _NSRange", "value": { "location": 7, "length": 5 } }
```

- A method's type encoding has the types of the fields, but not their names. frooky knows the names of `NSRange`, `CGPoint`, `CGSize`, `CGRect`, `CGVector`, `CGAffineTransform`, `CATransform3D`, `UIEdgeInsets`, `NSDirectionalEdgeInsets`, `UIOffset` and `CLLocationCoordinate2D`. Any other struct is a list of its values in their order, e.g. `[1, 2.5]`.
- Unions, bit fields, vectors and C++ classes by value aren't decoded: they are output as e.g. `[union Value not decoded]`, and so are the arguments after them, as frooky can't tell which registers they took.
