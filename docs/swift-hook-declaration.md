# Swift Hook Declaration (iOS, Preview)

> [!WARNING]
> Swift support is a **preview**, as it builds on [`frida-swift-bridge`](https://github.com/frida/frida-swift-bridge) `4.0.0-preview.1`, which is a preview itself: expect hooks that don't install, missing or wrong events, and changes to the format below.

A Swift hook collection hooks methods of one Swift class, struct or enum, or of every one matching a pattern. If the app has no Swift runtime, frooky logs a warning and installs none of them.

[frooky on iOS](./ios.md) describes how to reach an app, and [Under the Hood: Swift Hooks](./under-the-hood/swift.md) how these hooks work.

> [!TIP]
> [Best Practices](./best-practices.md#copy-the-official-declaration) says how to declare a Swift hook well.

<!-- TOC -->

- [Structure](#structure)
- [Basic Usage](#basic-usage)
- [Type Names](#type-names)
- [Methods and Overloads](#methods-and-overloads)
- [Mangled Symbols](#mangled-symbols)
- [Parameters and Return Values](#parameters-and-return-values)
- [Inherited Methods](#inherited-methods)
- [Stripped Apps](#stripped-apps)
- [Limitations](#limitations)

<!-- /TOC -->

## Structure

```yaml
swiftType: <type name or pattern>     # A class, a struct or an enum
settings:                             # Optional. Override the file's settings for this collection
  <settings>
hooks:
  - <method>                          # short form
  - [<method>, { <settings> }]        # short form with settings
  - method: <method>                  # long form
    params:                           # Optional. Selects an overload, with every argument except self. Default: all overloads
      - <type>
      - [<type>, <name>]                                          # The events show the name next to the value
      - [<type>, { <settings> }]
      - [<type>, <name>, { <settings> }]
      - { type: <type>, name: <name>, settings: { <settings> } }  # The same in the long form
    returns: { <settings> }           # Optional. Long form: { settings: { <settings> } }
    settings:                         # Optional. Override the collection's settings for this hook
      <settings>
```

| Form                | Hooks                                                                                                       |
| ------------------- | ----------------------------------------------------------------------------------------------------------- |
| Short               | All overloads of the method                                                                                 |
| Short with settings | All overloads of the method, with its own `settings`                                                        |
| Long                | The overload with the types of `params`, or all overloads without it, with its own `returns` and `settings` |

frooky reads the parameter and return types from the method's demangled symbol, so a hook without `params` needs no types. `params` works as in [Java hooks](./java-hook-declaration.md#method-overloads): it declares one overload in full, every parameter with its type as in Swift's documentation.

## Basic Usage

```yaml
swiftType: Foundation.URL
hooks:
  - init(string:)
  - appendingPathComponent
```

`swiftType` names a class, a struct or an enum. You don't need to know which: frooky finds out, and each event names the type with its kind, also for a pattern, e.g. `"swiftType": "Foundation.URL", "swiftKind": "struct"`.

See the [examples](./examples/ios/swift/01_basic_hooking/).

## Type Names

| You write                | Hooks                                                                      |
| ------------------------ | -------------------------------------------------------------------------- |
| `MyApp.LoginViewModel`   | The type `LoginViewModel` of the module `MyApp`                            |
| `LoginViewModel`         | The classes, structs and enums of this name in every module                |
| `CryptoKit.Insecure.MD5` | The type `MD5` nested in `Insecure`. `Insecure.MD5` and `MD5` match it too |
| `MyApp.*ViewModel`       | Every matching type. `*` matches any characters, also none                 |

Events always have the full name, see [Swift Events](./output.md#swift-events-ios-preview). `private` and `fileprivate` types are named and found like any other type. A type in an extension has the name of the extended type, e.g. `Foundation.URL.Bar` if your app adds `Bar` to `URL`. If several types have the same full name, as private types in two files can, frooky skips the methods with such a type and warns.

A hook on a type that isn't loaded yet is `waiting`. frooky hooks it once iOS has registered its classes, so what the module does while it loads is missed, see [When frooky Installs Each Hook](./hook-installation-timing.md#when-frooky-installs-each-hook).

See [`08_nested_types.yaml`](./examples/ios/swift/01_basic_hooking/08_nested_types.yaml).

## Methods and Overloads

A method is written as in Swift's documentation:

| Method                         | Hooks                                                        |
| ------------------------------ | ------------------------------------------------------------ |
| `authenticate`                 | Every overload of `authenticate`                             |
| `authenticate(user:password:)` | The overload with the argument labels `user` and `password`  |
| `passString(_:)`               | The overload with one unlabeled argument (`_`)               |
| `logout()`                     | The overload without arguments                               |
| `pass*`                        | Every overload of every method whose name starts with `pass` |

Instance, `static`, `class` and `final` methods and initializers can be hooked. frooky finds them by the symbols of their module. Public methods of frameworks always have one, those of an app only if it [isn't stripped](#stripped-apps).

Overloads with the same labels are told apart by the types of `params`, or by their [mangled symbols](#mangled-symbols):

```yaml
swiftType: Foundation.Data
hooks:
  - method: init(base64Encoded:options:)
    # init?(base64Encoded base64String: String, options: Data.Base64DecodingOptions = [])
    params: [[String, text], [Data.Base64DecodingOptions, options]]
    returns: { decoder: string }
  - method: init(base64Encoded:options:)
    # init?(base64Encoded base64Data: Data, options: Data.Base64DecodingOptions = [])
    params: [[Data, bytes, { maxLength: 4 }], [Data.Base64DecodingOptions, options]]
```

## Mangled Symbols

A mangled symbol, e.g. from a disassembler or the `symbol` field of an event, hooks exactly one method:

```yaml
swiftType: Foundation.URL
hooks:
  - $s10Foundation3URLV6stringACSgSSh_tcfC   # init?(string: String)
```

- Symbols start with `$s` (Swift 5), `$S` (4.2) or `_T0` (4). The additional `_` in Mach-O symbol tables can be left out.
- The symbol must belong to a method of the declared type. frooky searches the module of the type first, then the exports of all others and the symbols of the app. This way, it also finds a method that another module adds in an extension, unless the extension has a `where` clause.
- `swift demangle <symbol>` on a Mac shows the method.

## Parameters and Return Values

Without `params`, frooky takes the types from the method's symbol and names the arguments by their labels. With `params`, every argument has its type, without `self`:

```yaml
swiftType: Foundation.URLQueryItem
hooks:
  - method: init(name:value:)
    # init(name: String, value: String?)
    params:
      - [String, { argFilter: { equals: api_key } }]
      - ["String?", secret]
```

The types only select the overloads, and don't change how a value is decoded. If none fits, frooky warns and lists the types that the methods take. Types are compared like this:

| In the hook file                                                       | Matches                                                                   |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `String`, `Credentials`                                                | `Swift.String`, `MyApp.Credentials`                                       |
| `[Int]`, `"Int?"`                                                      | `Swift.Array<Swift.Int>`, `Swift.Optional<Swift.Int>`                     |
| `inout Int`                                                            | An `inout` argument of `Swift.Int`                                        |
| `Data.WritingOptions`, `NSData.WritingOptions`, `NSDataWritingOptions` | The C type `__C.NSDataWritingOptions`                                     |
| `TimeInterval`                                                         | `Swift.Double`. Other type aliases aren't resolved, e.g. `NSErrorPointer` |
| Any type                                                               | A generic parameter of the method                                         |

- Quote an Optional type inside `[...]`, as some YAML parsers reject the `?`.
- An `inout` argument is decoded on entry and on return, unless it has a `direction`.
- `returns` only has settings, e.g. `{ decoder: string }`. A method without a return value has no `returnValue`, and one that throws has an [`exception`](./output.md#common-event-fields) instead.
- `async` methods are recorded when they complete. On an iPhone without a jailbreak, some calls are [recorded without their result](./ios.md#missing-events).

[Decoders for Swift Hooks](./decoders/swift.md) lists the types that frooky decodes.

## Inherited Methods

A method name also finds an instance method that a class doesn't have itself but inherits from another Swift class. frooky hooks it there and records only the calls on instances of the named class and its subclasses. The event names the hooked class as `swiftType` and the superclass as `declaringClass`.

- Patterns only match the methods that a class has itself.
- An inherited `static` or `class` method is skipped with a warning that names the superclass: hook it there.

## Stripped Apps

In a stripped app, e.g. a release build, the app's own Swift methods have no symbols. frooky warns that the module has none, and can't find the methods by name or symbol. These hooks still work, see [`08_stripped_apps`](./examples/ios/swift/08_stripped_apps):

- **Swift hooks** of Apple's frameworks, and of the public API of embedded frameworks, e.g. a third-party SDK
- **Objective-C hooks** of classes derived from `NSObject` and their `@objc` methods, see [Swift Classes](./objc-hook-declaration.md#swift-classes)
- **Native hooks** by [`offset`](./native-hook-declaration.md#hooking-functions-without-a-symbol), which read the arguments as C values

## Limitations

- A method with a signature or type layout that `frida-swift-bridge` doesn't support is skipped with a warning:
  - a generic method with a same-type `where` clause, e.g. `where A.ParseOutput == Foundation.URL`
  - parameter packs (`repeat each T`)
  - noncopyable types (`~Copyable`)
- In a release build, the compiler can change the parameters of the app's own functions if it sees all of their callers. How frooky decodes such a call isn't tested.
- `javaStackTrace` and `installEarly` are only for Android. `callerFilter` compares the module of the direct caller.
- On an iPhone without a jailbreak, the app must be prepared with `gum-graft`, and some calls are missing, see [Limits Without a Jailbreak](./ios.md#limits-without-a-jailbreak).
