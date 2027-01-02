# Swift Hooks (iOS, Preview)

Swift hooks are a preview, as they build on `frida-swift-bridge` 4, which is one: some hooks may not install or may record wrong values, and the format can change. If an Objective-C or a native hook shows the same, prefer it.

A `swiftType` collection hooks methods of one Swift type, or of every type that matches a pattern. frooky reads the types from the method's symbol and names the arguments by their labels, so a method name alone is a complete hook.

```yaml
settings:
  callerFilter: { startsWith: MyApp }

hookCollections:
  # Docs: https://developer.apple.com/documentation/foundation/url/init(string:)
  - swiftType: Foundation.URL
    hooks:
      - init(string:) # short form
      - [appendingPathComponent, { maxLength: 64 }] # short form with settings, every overload

  # Docs: https://developer.apple.com/documentation/foundation/urlqueryitem/init(name:value:)
  - swiftType: Foundation.URLQueryItem
    hooks:
      - method: init(name:value:) # long form
        params:
          - [String, name, { argFilter: { equals: api_key } }]
          - ["String?", value]
```

## Types and Methods

- **`swiftType` names a class, a struct, an enum or a protocol.** frooky finds out which one it is, and events have it in `swiftKind`.
- **A protocol stands for every type that implements it,** and for its own code in an extension, e.g. `CryptoKit.HashFunction` with `finalize()` for all hash functions of CryptoKit. In the event, `swiftType` is the protocol, and `objectClass` the type that the method was called on, also for a `static` method. A pattern in `swiftType` finds no protocols.
- **A type is named `<Module>.<Type>`**, e.g. `Foundation.URL` or `MyApp.LoginViewModel`. Without the module, the types of this name in every module are hooked. A nested type is named as in Swift, e.g. `CryptoKit.Insecure.MD5`. A `*` matches any characters.
- **A method is written as in Swift's documentation:**

  | Method                         | Hooks                                    |
  | ------------------------------ | ---------------------------------------- |
  | `authenticate`                 | Every overload of `authenticate`         |
  | `authenticate(user:password:)` | The overload with these argument labels  |
  | `passString(_:)`               | The overload with one unlabeled argument |
  | `logout()`                     | The overload without arguments           |
  | `pass*`                        | Every overload of every matching method  |

- **Initializers are `init(...)`**, and instance, `static`, `class` and `final` methods can be hooked.
- **Not found by name:** a method that another module adds in an extension (use its mangled symbol) and one in an extension with a `where` clause. A property can't be hooked: for a class of Objective-C, hook its getter with an `objcClass`.
- **An inherited instance method of a Swift class is found too,** also next to overloads that the class has itself. frooky then records only the calls on instances of the named class. The same holds for a method that a type gets from a protocol, e.g. `hash(data:)` of `CryptoKit.SHA256`, but only by its exact name.
- **A subclass that overrides the method** isn't hooked, unless `includeSubclasses: true` is next to `swiftType`.
- **A mangled symbol hooks exactly one method**, e.g. `$s10Foundation3URLV6stringACSgSSh_tcfC`. `swift demangle '<symbol>'` on a Mac shows the method.

## Parameters and Return Values

- **`params` selects the overloads with these types**, and names the arguments. Every argument needs its type as in the method's declaration, without `self`. Overloads with the same labels are told apart this way.
- **The types don't change how a value is decoded.** `String` matches `Swift.String`, `"Int?"` an Optional, `"[Int]"` an array, `inout Int` an `inout` argument. Quote Optional and array types.
- **`returns` only takes settings**, e.g. `returns: { decoder: string }`. A method that throws has an `exception` in its event and no `returnValue`.
- **Decoded by type:** `String`, numbers and `Bool`, `Optional`, `Array`, `Set`, `Dictionary`, `Foundation.Data` and `[UInt8]` (text or hex), digests of CryptoKit (hex), `Date`, `URL`, structs by their fields, enums by the name of their case. Integers beyond 2^53 are decimal strings. A closure is its address.
- **An enum or option set of Apple's that is imported from C**, e.g. `URLRequest.CachePolicy`, is shown by name without a decoder. An `OptionSet` written in Swift is a struct with a `rawValue`: name its bits with `{ decoder: { bitmask: { prettyPrinted: 1, sortedKeys: 2 } } }`.
- **`decoder`:** `string`, `hex`, `base64`, `sha256`, `constant`, `bitmask`, `fields` or `elements`, and `call` for a type that is a class in Objective-C too. `slice` works on pointers, e.g. `[UnsafeRawPointer, bytes, { slice: { length: count } }]`. `set` works on numbers, `Bool` and `String`, also as an Optional or `inout`, but not on the result of an `async` method.
- **An instance of a class is shown by its `description` or `debugDescription`**, or by its class and address if it has none. `decoder: fields` shows its stored properties, and `{ decoder: { fields: [token] } }` only this one.
- **All values of a type alike:** an entry in `types` at the top of the file, e.g. `Foundation.Data: { decoder: hex }`. `Data` and `NSData` are two types.
- **`async` methods** are recorded when they complete.

## Stripped Apps

In a stripped app, e.g. a release build, the app's own Swift methods have no symbols, so frooky can't find them by name. These hooks still work:

- **Swift hooks on Apple's frameworks**, and on the public API of embedded frameworks, e.g. a third-party SDK.
- **Methods of the app's own types that a Swift protocol of Apple's declares**, e.g. `encode(to:)` with `swiftType: MyApp.*`, which shows what the app encodes. Only calls through the protocol are recorded, e.g. those of `JSONEncoder`.
- **Objective-C hooks** on classes derived from `NSObject` and their `@objc` methods, and on protocols of Objective-C, e.g. `NSURLSessionDelegate`, see [objc.md](./objc.md).
- **Native hooks by `offset`**, which read the arguments as C values, see [native.md](./native.md).

## Timing and Filters

- **Loaded types are hooked right away.** A type that loads later is `waiting`, and is hooked once iOS has registered its classes, so what its module does while it loads is missed.
- **`callerFilter`** compares the module of the direct caller, e.g. `{ startsWith: MyApp }`. Apple's frameworks call their own APIs too, so hooks on them usually need this filter.
- **Stack traces:** only `nativeStackTrace`. `javaStackTrace` and `installEarly` are only for Android.
- **An iPhone without a jailbreak** needs an app that was prepared with `gum-graft`, and some calls are missing, see [frooky on iOS](https://github.com/frooky-org/frooky/blob/main/docs/ios.md#limits-without-a-jailbreak).

More: [Hook Declaration](https://github.com/frooky-org/frooky/blob/main/docs/hook-declaration.md#swift-hooks-preview), [Decoders for Swift Hooks](https://github.com/frooky-org/frooky/blob/main/docs/decoders/swift.md), [examples](https://github.com/frooky-org/frooky/tree/main/docs/examples/ios/swift).
