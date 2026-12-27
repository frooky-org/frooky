# Decoders

Decoders turn the arguments and return values of a hooked call into structured output. frooky picks one for each value, so most hooks need no decoder settings.

This page covers the decoders and settings that all hooks share. What each kind of hook decodes on its own is on the [page of its language](#decoders-of-each-language).

<!-- TOC -->

- [How frooky Picks a Decoder](#how-frooky-picks-a-decoder)
- [Built-in Decoders](#built-in-decoders)
  - [`string`: Decode Bytes as Text](#string-decode-bytes-as-text)
  - [`base64`: Decode Base64 Text](#base64-decode-base64-text)
  - [`hex`: Decode Bytes and Numbers as Hex](#hex-decode-bytes-and-numbers-as-hex)
  - [`sha256`: Show a Checksum of Bytes](#sha256-show-a-checksum-of-bytes)
  - [`fields`: Choose the Fields to Show](#fields-choose-the-fields-to-show)
  - [`call`: Call Methods of an Object](#call-call-methods-of-an-object)
  - [`elements`: Show Each Element](#elements-show-each-element)
  - [`constant` and `bitmask`: Decode Named Constants](#constant-and-bitmask-decode-named-constants)
    - [A Map of Constants](#a-map-of-constants)
    - [Java Hooks: The Constants of a Class](#java-hooks-the-constants-of-a-class)
    - [iOS Hooks: Apple's Enums](#ios-hooks-apples-enums)
- [Choose a Decoder](#choose-a-decoder)
  - [`decoder`: Override the Default Decoder](#decoder-override-the-default-decoder)
  - [`types`: Decode All Values of a Type](#types-decode-all-values-of-a-type)
- [Decoder Settings](#decoder-settings)
  - [`direction`: Declare the Time of Decoding](#direction-declare-the-time-of-decoding)
  - [`slice`: Decode Only the Part With the Data](#slice-decode-only-the-part-with-the-data)
    - [`slice` in Java Hooks](#slice-in-java-hooks)
    - [`slice` in Native Hooks](#slice-in-native-hooks)
  - [`maxItems`, `maxLength` and `maxDepth`: Limit Large and Nested Values](#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values)
  - [`maxBytesRead`: Limit What `sha256` Reads](#maxbytesread-limit-what-sha256-reads)
  - [`byteFormat`: Choose How Byte Buffers Are Decoded](#byteformat-choose-how-byte-buffers-are-decoded)
  - [`objectId`: Follow an Object](#objectid-follow-an-object)
- [Decoding Doesn't Change the App](#decoding-doesnt-change-the-app)
- [Decoders of Each Language](#decoders-of-each-language)

<!-- /TOC -->

## How frooky Picks a Decoder

The first level that has a fitting decoder for a value decides how it is shown:

1. **[`decoder`](#decoder-override-the-default-decoder) at the value:** use this decoder for this value.
2. **[`types`](#types-decode-all-values-of-a-type) in the hook file:** use this decoder for this type in this file.
3. **Known by frooky:** the registry of types and functions that frooky includes, e.g. `Intent`, `NSString` or `struct sockaddr`.
4. **Rules of the language:** every other value, by what it is, e.g. an array, a struct or an object.

[How frooky Picks a Decoder](./decoder-resolution.md) has the details: examples for each language, values inside other values, and what happens if a decoder doesn't fit.

## Built-in Decoders

The decoders that you can [choose](#choose-a-decoder) in a hook file, e.g. `["byte[]", key, { decoder: hex }]`:

| Decoder                                                           | Java |   Native   |    ObjC    | Swift (preview) | Shows                                                                          |
| ----------------------------------------------------------------- | :--: | :--------: | :--------: | :-------------: | ------------------------------------------------------------------------------ |
| [`string`](#string-decode-bytes-as-text)                          |  ✅  |     ✅     |     ✅     |       ✅        | Bytes as text, and any object by its text                                      |
| [`base64`](#base64-decode-base64-text)                            |  ✅  |     ✅     |     ✅     |       ✅        | Base64 text or bytes as the bytes it encodes                                   |
| [`hex`](#hex-decode-bytes-and-numbers-as-hex)                     |  ✅  |     ✅     |     ✅     |       ✅        | Bytes or a number as hex                                                       |
| [`sha256`](#sha256-show-a-checksum-of-bytes)                      |  ✅  |     ✅     |     ✅     |       ✅        | A checksum in place of the bytes                                               |
| [`constant`](#constant-and-bitmask-decode-named-constants)        |  ✅  |     ✅     |     ✅     |       ✅        | An integer as the name of its constant                                         |
| [`bitmask`](#constant-and-bitmask-decode-named-constants)         |  ✅  |     ✅     |     ✅     |       ✅        | An integer as the names of the constants whose bits are set                    |
| [`fields`](#fields-choose-the-fields-to-show)                     |  ✅  | ✅ structs |     ✅     |       ✅        | The fields of an object or a struct that you name                              |
| [`elements`](#elements-show-each-element)                         |  ✅  |     ✅     |     ✅     |       ✅        | Each element of a list, an array or a map                                      |
| [`call`](#call-call-methods-of-an-object)                         |  ✅  |     ❌     |     ✅     |     ⚠️ some     | What methods of an object return, e.g. `isExpired()`. **Runs code of the app** |
| [`utf16`](./decoders-native.md#utf-16-strings)                    |  ❌  |     ✅     | ✅ C types |       ❌        | A pointer as a UTF-16 string                                                   |
| [`nullTerminatedArray`](./decoders-native.md#pointers-and-arrays) |  ❌  |     ✅     | ✅ C types |       ❌        | A pointer to pointers as an array that ends at a NULL pointer                  |
| [`fd`](./decoders-native.md#file-descriptors)                     |  ❌  |     ✅     | ✅ C types |       ❌        | An `int` file descriptor as the file, socket or pipe it refers to              |

**On a return value,** every built-in decoder and limit works too, see [Return Values](./hook-files.md#return-values), e.g. `returns: { decoder: base64 }`. `slice` doesn't. If a native function returns a buffer of a fixed length, give its type a name with a `slice` in [`types`](./decoders-native.md#own-type-names), e.g. `uuid_t: [unsigned char *, { decoder: hex, slice: { length: 16 } }]`, and declare `returns: uuid_t`.

### `string`: Decode Bytes as Text

Decodes bytes as UTF-8. Bytes that aren't valid UTF-8, and ASCII text with control characters, e.g. a NUL byte, are shown as ASCII with `.` for each byte that isn't printable, except tabs and line breaks. A number or a boolean is shown as text, e.g. `"255"` or `"true"`.

| Hook        | Decodes                                                                                                                                                                                                                                                                                |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Java        | A `byte[]` or a number. Any other object by its `toString()`                                                                                                                                                                                                                           |
| Native      | The bytes that a pointer points to, up to the NUL terminator. With a `length` in a `slice`, NUL bytes don't end the text. `char *`, and `unsigned char *` without a `length`, are decoded this way by default. On Android also a `jstring` or a `jbyteArray`. A number passed by value |
| Objective-C | An `NSData`. An `NSURL` by its absolute string, an `NSDate` by its time, and any other object by its `-description`                                                                                                                                                                    |
| Swift       | A `Foundation.Data`, a `[UInt8]`, a `String`, a `Character` or a number. A type that is a class in Objective-C too, e.g. `URL`, by its text, and an instance of a class by its `description`                                                                                           |

```yaml
module: libreceiveFundamentalReference.so
hooks:
  - symbol: send_message
    params:
      - [const void *, buf, { slice: { length: len }, decoder: string }]
      - [int, len]
```

This decodes `buf` as `"Hello frooky"`.

### `base64`: Decode Base64 Text

Decodes standard and URL-safe base64, with or without padding. Whitespace is ignored. The result is shown as text if it is printable UTF-8, otherwise as hex. A value that isn't base64, e.g. a number, is decoded as without a `decoder`, with a warning.

| Hook        | Decodes                                                                                                                  |
| ----------- | ------------------------------------------------------------------------------------------------------------------------ |
| Java        | A `String`, `byte[]` or `char[]`. Any other object by its `toString()`                                                   |
| Native      | The text that a pointer points to, up to the NUL terminator or the `length` of a `slice`, or a `jstring` or `jbyteArray` |
| Objective-C | An `NSString` or `NSData`. Any other object by its `-description`                                                        |
| Swift       | A `Swift.String`, `Swift.Character`, `Foundation.Data` or `[UInt8]`                                                      |

```yaml
javaClass: android.util.Base64
hooks:
  - method: decode
    params:
      - [java.lang.String, str, { decoder: base64 }]
      - [int, flags]
```

This decodes `"SGVsbG8gZnJvb2t5"` as `"Hello frooky"`, and the base64 of binary data as e.g. `"0x000102030405"`.

### `hex`: Decode Bytes and Numbers as Hex

Decodes bytes as one hex string, e.g. `"0x48656c6c6f"`, and a number by the bits of its type: `-1` is `"0xffffffff"` as an `int` and `"0xff"` as a `byte`. A `float` or `double` is shown as its IEEE 754 bits, e.g. `1.5` as a `float` is `"0x3fc00000"`. `true` is `"0x1"`.

| Hook        | Decodes                                                                                                                                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Java        | A `byte[]`, the UTF-8 bytes of a `String`, a number, or an array of other numbers as a list, e.g. `["0x48", "0xffffffff"]`                                                                                   |
| Native      | A number passed by value, or the memory that a pointer points to: up to the NUL byte of bytes, one element of any other type, a whole struct, or the `length` of a `slice`. Also a `jstring` or `jbyteArray` |
| Objective-C | An `NSData`, the UTF-8 bytes of an `NSString`, or an `NSNumber`                                                                                                                                              |
| Swift       | A `Foundation.Data`, `[UInt8]`, `Swift.String`, `Swift.Character` or a number                                                                                                                                |

```yaml
javaClass: java.io.FileOutputStream
hooks:
  - method: write
    params:
      - ["byte[]", b, { decoder: hex }]
```

This decodes the bytes of `"Hello frooky"` as `"0x48656c6c6f2066726f6f6b79"`.

Examples for `string`, `base64` and `hex`: [Java](./examples/android/java/03_decoders/03_custom_decoders.yaml), [native](./examples/android/native/03_decoders/01_strings_and_buffers.yaml), [Objective-C](./examples/ios/objc/03_decoders/02_custom_decoders.yaml), [Swift](./examples/ios/swift/03_decoders/03_custom_decoders.yaml)

### `sha256`: Show a Checksum of Bytes

Shows a checksum in place of the bytes: the SHA-256 of all bytes that `hex` would show, also of those after `maxLength`. frooky calculates it, not the app, and the bytes can't be restored from it. Use it to find a known key or file, which you hash with `sha256sum` on your computer, or to compare large buffers.

- If the data comes in several calls, each event has the checksum of its part.
- If the buffer is larger than its data, add a `slice`, or the bytes after the data count too.
- A value of more than [`maxBytesRead`](#maxbytesread-limit-what-sha256-reads) is shown as without the decoder, with a warning, as the checksum of a part would be a wrong one.

```yaml
javaClass: java.security.MessageDigest
hooks:
  - method: update
    params:
      - ["byte[]", input, { decoder: sha256 }]
```

This decodes the bytes of `"Hello frooky"` as `"8d038d384e5cd7101da9bba52fa14464634bbe28f52f2b018ea03d074014f49a"`.

Examples: [Java](./examples/android/java/03_decoders/03_custom_decoders.yaml), [native](./examples/android/native/03_decoders/12_java_strings_and_byte_arrays.yaml)

### `fields`: Choose the Fields to Show

Shows the fields of a Java or Objective-C object, a C struct or a Swift value that you name, in this order. It fits a value with many fields, or one that frooky shows in another way:

```yaml
javaClass: android.app.ApplicationPackageManager   # the class behind the abstract PackageManager
hooks:
  - method: getPackageInfo
    params:
      - [java.lang.String, packageName]
      - [int, flags]
    returns: { decoder: { fields: [packageName, [versionName, version], [applicationInfo, { decoder: { fields: [targetSdkVersion] } }]] } }
```

```json
{ "type": "android.content.pm.PackageInfo", "value": { "packageName": "value_passing_java.frooky.target.app", "version": "1.0", "applicationInfo": { "targetSdkVersion": 37 } } }
```

| Form                            | Shows                                                                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `versionName`                   | The field `versionName`                                                                                                         |
| `[versionName, version]`        | The field `versionName` under another name                                                                                      |
| `[key, { decoder: hex }]`       | The field with settings of its own: `decoder`, `maxLength`, `maxItems`, `maxDepth`, `maxBytesRead`, `byteFormat` and `objectId` |
| `[mKey, key, { decoder: hex }]` | Both                                                                                                                            |
| `"m*"`                          | All fields whose name matches. `*` matches any characters                                                                       |

- **One field** needs no list: `{ fields: token }`. It is shown as `{ "token": ... }` too.
- **`decoder: fields`** shows all of them.
- **A field that is `null`** is shown if the hook file chooses the fields. Where frooky chooses them, e.g. for an `Intent`, it leaves such a field out.
- **A field that is named twice** is shown once, as the first one says: `[[key, { decoder: hex }], "*"]` shows all fields, and `key` as hex.
- **A field that doesn't exist** is left out with a warning, which lists the fields of the value. So a wrong name tells you the right ones.
- **Java:** also private and inherited fields. Reading a field runs no code.
- **Objective-C:** the [instance variables](./decoders-objc.md#fields-of-an-object) of an object, e.g. `_token`, also those of its superclasses and those declared in Swift.
- **Native and Objective-C:** the fields of a [struct](./decoders-native.md#structs) of `types` or of one that frooky knows, and of a struct that an Objective-C method gets by value.
- **Swift:** the stored fields of a struct or a class, also those of its superclasses.
- **With `call`:** on an object, `fields` can be combined with [`call`](#call-call-methods-of-an-object), e.g. `{ fields: [path], call: [exists] }`.

Examples: [Java](./examples/android/java/03_decoders/08_fields_and_call.yaml), [native](./examples/android/native/03_decoders/11_types_with_settings.yaml), [Objective-C](./examples/ios/objc/03_decoders/07_fields.yaml), [Swift](./examples/ios/swift/03_decoders/08_fields.yaml)

### `call`: Call Methods of an Object

Calls the methods that you name and shows what they return. It is for what no field has, e.g. a value that the object calculates:

```yaml
javaClass: java.io.FileOutputStream
hooks:
  - method: $init
    params:
      - [java.io.File, file, { decoder: { fields: [path], call: [exists, [length, size]] } }]
      - [boolean, append]
```

```json
{ "type": "java.io.File", "name": "file", "value": { "path": "/data/user/0/value_passing_java.frooky.target.app/files/session.txt", "exists": true, "size": 12 } }
```

`exists` and `length` tell whether the app overwrites a file, and how large it was. A `File` has only its `path` in a field.

> [!WARNING]
> **`call` can change what the app does.** frooky runs the method in the app, on the thread of the hooked call and before the app goes on. A method that looks harmless can create a file, open a connection, count something, wait for a lock or throw. **Use it with care:**
>
> - Prefer [`fields`](#fields-choose-the-fields-to-show) if a field has the value: reading it runs no code.
> - Name the methods, and look at what they do. A pattern such as `"get*"` also calls those that you don't know.
> - If the app behaves differently with frooky than without it, remove `call` first.

**Only methods without arguments** can be called. frooky doesn't know what to pass to any other, so it leaves such a method out with a warning.

| Form                                             | Calls                                                                     |
| ------------------------------------------------ | ------------------------------------------------------------------------- |
| `call: exists`                                   | This method. The event has it as `{ "exists": ... }`                      |
| `call: [exists, length]`                         | Both                                                                      |
| `[length, size]` in the list                     | The method, shown under another name: `call: [[length, size]]`            |
| `[getKey, { decoder: hex }]`                     | The method, with [settings](#fields-choose-the-fields-to-show) of its own |
| `[getParentFile, { decoder: { call: exists } }]` | A method of what the first one returns                                    |
| `"get*"`                                         | Several methods, see below                                                |

| Hooks           | What can be called                                                                                                                                                                                              | A pattern selects                                                                                      |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Java            | Every method without arguments that returns something, also a private one                                                                                                                                       | Public methods that start with `get`, `is` or `has`, see [Java](./decoders-java.md#call-in-java-hooks) |
| Objective-C     | Every method without arguments that returns something, e.g. `HTTPMethod` of an `NSURLRequest`, except those that manage memory, e.g. `release`                                                                  | The properties of the class                                                                            |
| Swift (preview) | What Objective-C can call too: the methods of a type that is a class there, e.g. `host` of a `URL`, and those marked with `@objc`. Others would need new code in the app, which iOS forbids without a jailbreak | The properties of the class in Objective-C                                                             |
| Native          | Nothing, as a struct has no methods                                                                                                                                                                             | -                                                                                                      |

- **The name in the event** is the one that you write: `getHost`, not `host`.
- **A method that doesn't exist** or needs arguments is left out with a warning, which lists methods that you can call.
- **A Java method that throws** is shown as `null`. If nothing that you name can be read, frooky logs a warning and shows the object as without the decoder. **An Objective-C method that raises an exception can end the app.**
- **A field and a method with the same name** need another name for one of them: `{ fields: [[isAdmin, field]], call: isAdmin }`.

Examples: [Java](./examples/android/java/03_decoders/08_fields_and_call.yaml), [Objective-C](./examples/ios/objc/03_decoders/06_call.yaml), [Swift](./examples/ios/swift/03_decoders/07_call.yaml)

### `elements`: Show Each Element

Shows each element of a list, a set or an array, and the entries of a map. frooky does this without a decoder for most values, so `elements` is only for those that it shows in another way:

| Value                                                                                       | Without `elements`                                      |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| A list or a map whose class is one of the app, as reading its elements runs code of the app | [By its `toString()`](./decoders-java.md#other-objects) |
| A `char[]` or a `java.nio.file.Path`                                                        | As text                                                 |
| An `unsigned char *` with the `length` of a `slice`, or a `[UInt8]` of Swift                | As text or hex                                          |

```yaml
javaClass: org.owasp.mastestapp.MastgTest
hooks:
  - method: receiveHeaders
    params:
      - [org.owasp.mastestapp.Headers, headers, { decoder: elements }]
```

This shows a map of the app as `{ "Accept": { "type": "java.lang.String", "value": "application/json" } }`.

See [`08_fields_and_call.yaml`](./examples/android/java/03_decoders/08_fields_and_call.yaml).

### `constant` and `bitmask`: Decode Named Constants

Both decode an integer to the names of constants:

| Decoder    | Shows                                                                                      | Without a match                                     |
| ---------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| `constant` | The name of the constant with this value, e.g. `"ENCRYPT_MODE"`                            | The value                                           |
| `bitmask`  | A list of the constants whose bits are set, e.g. `["PERMISSION_READ", "PERMISSION_SHARE"]` | Bits without a name as one hex text, e.g. `"0x100"` |

In a `bitmask`, a constant with several bits wins over those it includes, and one with the value `0` is only shown if no bit is set.

The names come from one of these sources:

| Source                                                                      | Hooks                             | Example                                          |
| --------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------ |
| [A map in the hook file](#a-map-of-constants)                               | All                               | `{ decoder: { constant: { AF_INET: 2 } } }`      |
| [The constants of a class](#java-hooks-the-constants-of-a-class)            | Java                              | `{ decoder: { constant: { names: "*_MODE" } } }` |
| [An enum of Apple's](#ios-hooks-apples-enums)                               | Objective-C, Swift, native on iOS | `[LAPolicy, policy]`                             |
| [Constants of system calls](./decoders-native.md#constants-of-system-calls) | Native, Objective-C               | `{ decoder: { bitmask: openFlags } }`            |

Swift's own enums are shown by name without a decoder. A list, an array or a pointer to integers is decoded number by number, e.g. the `int` of an `int *`. In Java hooks, the boxed classes such as `Integer` work too.

#### A Map of Constants

```yaml
module: libreceiveFundamentalValue.so
hooks:
  - symbol: set_permissions
    params:
      - [unsigned int, permissions, { decoder: { bitmask: { PERMISSION_READ: 0x1, PERMISSION_WRITE: 0x2, PERMISSION_SHARE: 0x4 } } }]
```

A 32-bit integer is compared by its bits, so `0x80000000` matches the `int` `-2147483648`. In Java hooks, a map is useful if no class declares the constants, or if the app is obfuscated.

#### Java Hooks: The Constants of a Class

Java keeps the names and values of `static final` fields at runtime, so frooky can read them from a class:

| `decoder`                                           | Constants                                           |
| --------------------------------------------------- | --------------------------------------------------- |
| `constant`                                          | All `static final` fields of the hooked class       |
| `{ constant: { names: "*_MODE" } }`                 | Those whose names match. `*` matches any characters |
| `{ constant: { class: <class>, names: "*_MODE" } }` | The same of another class. `names` is optional      |

```yaml
hookCollections:
  - javaClass: javax.crypto.Cipher
    hooks:
      - method: init
        params:
          - [int, opmode, { decoder: { constant: { names: "*_MODE" } } }]       # "ENCRYPT_MODE"
          - [java.security.Key, key]
  - javaClass: android.security.keystore.KeyGenParameterSpec.Builder
    hooks:
      - method: $init
        params:
          - [java.lang.String, keystoreAlias]
          # ["PURPOSE_SIGN", "PURPOSE_VERIFY"]
          - [int, purposes, { decoder: { bitmask: { class: android.security.keystore.KeyProperties, names: "PURPOSE_*" } } }]
```

- **Inherited constants are included:** frooky reads the `static final` fields of the class, then those of its superclasses and interfaces. With [`includeSubclasses: true`](./java-hook-declaration.md#subclasses-abstract-classes-and-interfaces), lookup starts at the collection's `javaClass`, e.g. `PackageManager` rather than `ApplicationPackageManager`.
- **Use `names` if several constants have the same value.** `Cipher` also declares `PUBLIC_KEY`, which is `1` like `ENCRYPT_MODE`. Otherwise the first one of the class is shown.
- **Only fields of the value's type are used**, e.g. `int` fields for an `int`. `String` constants are never matched.
- **The class** is searched in the app's default class loader, then in the one of the hooked class. If it isn't found or has no matching field, frooky logs a warning and shows the number.

Other common flags:

| Parameter                                | `bitmask`                                                             |
| ---------------------------------------- | --------------------------------------------------------------------- |
| `flags` of `Intent.setFlags()`           | `{ names: "FLAG_ACTIVITY_*" }`                                        |
| `flags` of `PendingIntent.getActivity()` | `{ names: "FLAG_*" }`                                                 |
| `flags` of `Context.registerReceiver()`  | `{ class: android.content.Context, names: "RECEIVER_*" }`             |
| `flags` of `Window.setFlags()`           | `{ class: android.view.WindowManager.LayoutParams, names: "FLAG_*" }` |

Examples: [Java](./examples/android/java/03_decoders/03_custom_decoders.yaml), [native](./examples/android/native/03_decoders/04_constants_and_bitmasks.yaml)

#### iOS Hooks: Apple's Enums

An iOS app only has the numbers of a C enum. frooky has the names and values of the enums and options in the iOS SDK, and shows them if the hook declares the type:

```yaml
objcClass: LAContext
hooks:
  - method: "-canEvaluatePolicy:error:"
    params:
      - [LAPolicy, policy]      # "LAPolicyDeviceOwnerAuthenticationWithBiometrics"
      - [NSError **, error, { direction: out }]
```

This also works in native and Swift hooks, and for the `returns` of a native hook. Where the type is only an integer, e.g. in an app's own method, name the enum:

```yaml
module: MyApp
hooks:
  - offset: 0x1a2b4
    params: [[long, policy, { decoder: { constant: { enum: LAPolicy } } }]]
```

- **Options** that can be combined, e.g. `NSDataWritingOptions`, are shown as a list.
- **To get the number,** declare the type as `NSInteger`.
- **Names:** the enum is written as in C (`NSURLRequestCachePolicy`) or in Swift (`URLRequest.CachePolicy`), and the constants are shown as in C. A Swift name that could also be a type of the app, e.g. `TextAlignment`, isn't taken for Apple's: use the C name.
- **Swift hooks** show the names also without `params` and for the return value.
- **Known enums** are those declared with `NS_ENUM`, `NS_OPTIONS`, `CF_ENUM` and `CF_OPTIONS`, in the SDK that frooky was built with. A hook file that names another one with `enum` is rejected: write a map instead.
- **With the plain `frida` CLI**, i.e. without frooky's host, Swift hooks show the number.

See [`05_constants_and_bitmasks.yaml`](./examples/ios/swift/08_stripped_apps/05_constants_and_bitmasks.yaml). [Under the Hood](./under-the-hood/decoders.md#names-of-apples-enums) explains where the names come from.

## Choose a Decoder

You can choose a decoder in two scopes, see [Scope of Settings and Decoders](./hook-files.md#scope-of-settings-and-decoders):

- **[`decoder`](#decoder-override-the-default-decoder) on a parameter, `returns` or a member (value scope):** use this decoder for this single value.
- **[`types`](#types-decode-all-values-of-a-type) at the top of the hook file (file scope):** use this decoder for every value of this type in this hook file, also inside other values, without affecting other hook files in the same run.

If both fit a value, `decoder` wins.

### `decoder`: Override the Default Decoder

`decoder` selects one of the [built-in decoders](#built-in-decoders):

```yaml
- ["byte[]", key, { decoder: hex }]                                       # a decoder
- ["byte[]", iv, { decoder: hex, maxLength: 20 }]                         # a decoder and another setting
- [int, mode, { decoder: { constant: { ENCRYPT: 1, DECRYPT: 2 } } }]      # a decoder with its options
- [com.example.Session, session, { decoder: { fields: [token, user] } }]
```

**Options** are inside `decoder` and belong to this one decoder, e.g. the names of the constants. **[Settings](#decoder-settings)** such as `maxLength` are next to `decoder`.

`decoder` wins over the decoder frooky would pick and over `byteFormat`. If it doesn't fit the value or fails, frooky logs a warning and [picks the next one](./decoder-resolution.md#a-decoder-that-doesnt-fit), e.g. `decoder: base64` on a `String` that isn't base64 gives the string.

A hook only accepts the decoders of its kind. frooky rejects a hook file with another one, e.g. `decoder: fd` in a Java hook, and lists the valid names. An entry of `types` can have any of them, as it applies to all kinds of hooks. A hook without this decoder ignores it with a warning.

The name of a decoder has only letters and digits, e.g. `hex` or `utf16`. A name with a `/`, e.g. `acme/jwt`, is reserved for decoders that frooky doesn't include: frooky has none of them yet and rejects such a name. The names that start with `frooky/` are reserved for the frooky project.

### `types`: Decode All Values of a Type

`types` at the top of a hook file says how the values of a type are decoded, in every hook of the file, also inside other values:

```yaml
types:
  # a Java class or interface: its settings
  com.example.Session:
    decoder: { fields: [token, user], call: [isExpired] }
    maxLength: 20
  # a name in C: the type that it stands for, with settings if it needs them
  GLfloat: float
  uuid_t: [unsigned char *, { decoder: hex, slice: { length: 16 } }]
  # a struct: its fields
  struct point: { fields: [[int, x], [int, y]] }
  # an Objective-C class and a Swift type: its settings
  NSData: { decoder: hex }
  Foundation.Data: { decoder: hex }

hookCollections:
  - javaClass: com.example.Api
    hooks:
      - login
```

| Type                             | Value                                                  | Details                                               |
| -------------------------------- | ------------------------------------------------------ | ----------------------------------------------------- |
| A Java class, interface or array | Its settings                                           | [Own Classes](./decoders-java.md#own-classes)         |
| A name of a C type               | The type that it stands for, or `[type, { settings }]` | [Own Type Names](./decoders-native.md#own-type-names) |
| A C struct                       | Its fields, or its declaration in C                    | [Structs](./decoders-native.md#structs)               |
| A C struct that frooky knows     | Its settings                                           | [Known Structs](./decoders-native.md#known-structs)   |
| An Objective-C class             | Its settings                                           | [Own Classes](./decoders-objc.md#own-classes)         |
| A Swift type                     | Its settings                                           | [Own Types](./decoders-swift.md#own-types)            |

- **Settings:** `decoder`, `maxLength`, `maxItems`, `maxDepth`, `maxBytesRead`, `byteFormat` and `objectId`, and in C also `slice` with numbers.
- **Precedence:** they win over the settings of the file, the collection and the hook, and over what frooky knows about the type. Those of a parameter or a return value win over them.
- **The keys of a map** don't change, see [Values Inside a Value](./decoder-resolution.md#values-inside-a-value).

Examples: [Java](./examples/android/java/03_decoders/07_types.yaml), [native](./examples/android/native/03_decoders/11_types_with_settings.yaml), [Objective-C](./examples/ios/objc/03_decoders/05_types.yaml), [Swift](./examples/ios/swift/03_decoders/06_types.yaml)

## Decoder Settings

| You want to                                                                                         | Use                                                                                                   | Set on                  |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------- |
| Read a buffer that the method or function fills                                                     | [`direction: out`](#direction-declare-the-time-of-decoding)                                           | Parameter               |
| Read only the part of a buffer that holds the data                                                  | [`slice`](#slice-decode-only-the-part-with-the-data)                                                  | Parameter               |
| Show the names of constants or flags, some fields of an object, or bytes as text, hex or a checksum | [`decoder`](#decoder-override-the-default-decoder)                                                    | Parameter, return value |
| Show more or less of large values                                                                   | [`maxItems`, `maxLength`, `maxDepth`](#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values) | Everywhere              |
| Show buffers as text or as hex                                                                      | [`byteFormat`](#byteformat-choose-how-byte-buffers-are-decoded)                                       | Everywhere              |
| See which events are about the same object                                                          | [`objectId`](#objectid-follow-an-object)                                                              | Everywhere              |
| Only record calls with certain values                                                               | [`argFilter`](./filters-and-stack-traces.md#argument-filters)                                         | Parameter               |
| Only record calls with certain results                                                              | [`returnFilter`](./filters-and-stack-traces.md#return-filters)                                        | Return value            |
| Know why a native call failed                                                                       | [`errno`](./decoders-native.md#errno)                                                                 | Native return value     |

```yaml
settings:
  byteFormat: hex                                # every buffer as hex ...
hookCollections:
  - javaClass: javax.crypto.Cipher
    hooks:
      - method: doFinal
        params:
          - ["byte[]", input, { decoder: string }]   # ... but this one as text
```

[All Settings](./hook-files.md#all-settings) lists the defaults, [Scope of Settings and Decoders](./hook-files.md#scope-of-settings-and-decoders) what each setting reaches, and [Settings Precedence](./hook-files.md#settings-precedence) which level wins.

### `direction`: Declare the Time of Decoding

By default, an argument is decoded when the function or method is called. Buffers and arrays are often filled by it, so they must be decoded later:

| `direction`    | Decoded on                         | In the event           |
| -------------- | ---------------------------------- | ---------------------- |
| `in` (default) | Entry                              | `argsIn`               |
| `out`          | Return, for output buffers         | `argsOut`              |
| `inout`        | Both, to see how the value changed | `argsIn` and `argsOut` |

**Native output buffer (`direction: out`):**

`read(int fd, void *buf, size_t count)` fills `buf`, and returns how many bytes it wrote:

```yaml
module: libc.so
hooks:
  - symbol: read
    params:
      - [int, fd]
      - [void *, buf, { direction: out, slice: { length: $ret }, decoder: string }]
      - [size_t, count]
    returns: ssize_t
```

**Java output array (`direction: out`):**

[`MessageDigest.digest(byte[], int, int)`](<https://developer.android.com/reference/java/security/MessageDigest#digest(byte[],%20int,%20int)>) computes the hash and writes it into `buf`, so `buf` must be decoded on return:

```yaml
javaClass: java.security.MessageDigest
hooks:
  - method: digest
    params:
    - ["byte[]", buf, { direction: out }]
    - [int, offset]
    - [int, len]
```

**Java in-place mutation (`direction: inout`):**

[`Arrays.fill(char[], char)`](<https://developer.android.com/reference/java/util/Arrays#fill(char[],%20char)>) overwrites every character of `a`, e.g. of a password that the app no longer needs:

```yaml
javaClass: java.util.Arrays
hooks:
  - method: fill
    params:
      - ["char[]", a, { direction: inout }]
      - [char, val]
```

The event records `a` both on entry (`"secret"` in `argsIn`) and on return (`"000000"` in `argsOut`).

See [`02_output_parameters.yaml` (Java)](./examples/android/java/02_parameters_and_return_values/02_output_parameters.yaml) and [`02_output_parameters.yaml` (native)](./examples/android/native/02_parameters_and_return_values/02_output_parameters.yaml).

### `slice`: Decode Only the Part With the Data

Often only the call tells which part of a value holds data: a buffer has a separate length, or a Java method only uses part of a `byte[]`. `slice` passes these values to the decoder:

```yaml
- [const void *, buf, { slice: { length: len } }]                # the first `len` bytes
- ["byte[]", input, { slice: { offset: off, length: len } }]     # `len` bytes from `off`
- ["byte[]", key, { slice: { length: 32 } }]                     # always the first 32 bytes
```

| Key      | Meaning                                                                                  | Default                                                                                                                                                                                        |
| -------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `length` | How many elements to decode                                                              | The rest of a Java array or of a C array such as `int[4]`, up to the `\0` of a C string, or one element of another native pointer. A `void *` and a pointer to an unknown type need a `length` |
| `offset` | How many elements to skip before decoding, e.g. where the data starts in a Java `byte[]` | `0`                                                                                                                                                                                            |

Both count what the array holds or the pointer points to: the bytes of a `byte[]` or a `void *`, the characters of a `char[]`, the `int`s of an `int[]` or an `int *`. A `slice` needs at least one of the two. The value of each is one of:

- **The name of another parameter** of the same function or method. That parameter is decoded first, by its type: a `size_t` as a number, an `int *` as the `int` it points to. For a parameter with `direction: out`, it's decoded on return as well, so it can be a value the function writes.
- **`$ret`, the return value.** Only for a parameter with `direction: out`, since the return value only exists once the call returns. A native hook also needs a `returns`, unless frooky [knows the function](./native-hook-declaration.md#known-functions).
- **A number**, e.g. `length: 32` for a key whose length is fixed but not passed. It must be a whole number that isn't negative; a number in quotes (`"32"`) would be the name of a parameter and is rejected.

frooky skips a hook and logs a warning if its `slice` names a parameter the hook doesn't declare, uses `$ret` where there is no return value yet, or is set on a value without parts, such as an `int`, a `java.lang.String` or a `java.util.List`. The other hooks of the file are installed.

If a length or an offset isn't a non-negative integer when the hook fires, such as `-1` when `read` fails, the parameter is `null`.

Text that the caller passes to a native function is the exception: many C APIs, e.g. [`sqlite3_bind_text`](https://sqlite.org/c3ref/bind_blob.html), take a negative length, usually `-1`, for "up to the terminator". frooky reads the text the same way. This applies to `char *`, UTF-16 pointers, `decoder: string` and `decoder: utf16`, if the parameter has the default `direction: in` and `length` names a parameter.

`slice` says which part of a value is the data, while [`maxLength` and `maxItems`](#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values) say how much of the data to show at most. Use both to show at most 256 bytes of a buffer that holds `len` bytes: `{ slice: { length: len }, maxLength: 256 }`.

Examples: [Java](./examples/android/java/04_decoder_settings/04_slice.yaml), [native](./examples/android/native/03_decoders/01_strings_and_buffers.yaml), [Swift](./examples/ios/swift/04_decoder_settings/06_slice.yaml)

#### `slice` in Java Hooks

Java can't pass a pointer into the middle of an array, so many APIs take an array with an offset and a length and only use that slice. `slice` works on every array, e.g. `byte[]`, `int[]` or `java.lang.String[]`, and with every decoder. A slice that reaches past the end of the array is cut to the array.

[`SecretKeySpec(byte[] key, int offset, int len, String algorithm)`](<https://developer.android.com/reference/javax/crypto/spec/SecretKeySpec#SecretKeySpec(byte[],%20int,%20int,%20java.lang.String)>) takes the key from the middle of a larger buffer. With `slice`, only the key is decoded, not the whole buffer:

```yaml
javaClass: javax.crypto.spec.SecretKeySpec
hooks:
  - method: $init
    params:
    - ["byte[]", key, { slice: { offset: offset, length: len } }]
    - [int, offset]
    - [int, len]
    - [java.lang.String, algorithm]
```

Common APIs that pass a slice:

| API                                                                                   | Parameter | Settings                                               |
| ------------------------------------------------------------------------------------- | :-------: | ------------------------------------------------------ |
| `SecretKeySpec(byte[] key, int offset, int len, String algorithm)`                    |   `key`   | `{ slice: { offset: offset, length: len } }`           |
| `IvParameterSpec(byte[] iv, int offset, int len)`                                     |   `iv`    | `{ slice: { offset: offset, length: len } }`           |
| `Cipher.update(byte[] input, int inputOffset, int inputLen)`, also `doFinal`          |  `input`  | `{ slice: { offset: inputOffset, length: inputLen } }` |
| `Mac.update(byte[] input, int offset, int len)`, also `MessageDigest` and `Signature` |  `input`  | `{ slice: { offset: offset, length: len } }`           |
| `OutputStream.write(byte[] b, int off, int len)`                                      |    `b`    | `{ slice: { offset: off, length: len } }`              |
| `InputStream.read(byte[] b, int off, int len)`, with `direction: out`                 |    `b`    | `{ slice: { offset: off, length: $ret } }`             |

`read` returns how many bytes it read, so the return value is the length of the slice. Hook the class that implements `read`, e.g. `FileInputStream`, since most streams override it:

```yaml
javaClass: java.io.FileInputStream
hooks:
  - method: read
    params:
    - ["byte[]", b, { direction: out, decoder: string, slice: { offset: off, length: $ret } }]
    - [int, off]
    - [int, len]
```

#### `slice` in Native Hooks

`slice` works on every pointer and array whose elements frooky can count, and with every decoder:

| Pointer                                                                                        | `length` and `offset` count                                                   |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `void *`, `char *`, `uint8_t *`, and pointers to a type that frooky doesn't know, e.g. `SSL *` | Bytes. NUL bytes don't end the text or the buffer                             |
| `const jchar *` and other [UTF-16 pointers](./decoders-native.md#utf-16-strings)               | Code units of 2 bytes. 0 units don't end the text                             |
| `int *`, `char **`, `struct point *`, ...                                                      | Elements, see [Pointers and Arrays](./decoders-native.md#pointers-and-arrays) |

Two values take only one of the keys: a [`struct sockaddr *`](./decoders-native.md#socket-addresses) the `length` of the address in bytes, and `nullTerminatedArray` an `offset`, e.g. to skip `argv[0]`.

Without `offset`, decoding starts at the pointer. C usually passes a slice as a pointer to its start (`buf + off`), so `offset` is only needed for APIs that pass the start and the offset separately.

[`send`](https://www.man7.org/linux/man-pages/man2/send.2.html) passes the length of `buf` as `len`:

```yaml
module: libc.so
hooks:
  - symbol: send
    params:
      - [int, sockfd]
      - [const void *, buf, { slice: { length: len }, decoder: string }]
      - [size_t, len]
      - [int, flags]
    returns: ssize_t
```

[`EVP_EncryptUpdate`](https://docs.openssl.org/3.0/man3/EVP_EncryptInit/) of OpenSSL encrypts `inl` bytes of `in` and writes the result into `out`. How many bytes it writes depends on the cipher, and it stores that number in `*outl`:

```c
int EVP_EncryptUpdate(EVP_CIPHER_CTX *ctx,       // Cipher context
                      unsigned char *out,        // Output buffer
                      int *outl,                 // Number of bytes written to out
                      const unsigned char *in,   // Input buffer
                      int inl);                  // Length of the input buffer
```

So `out` and `outl` are decoded on return, and `outl`, read as the `int` it points to, is the length of `out`:

```yaml
module: libcrypto.so
hooks:
  - symbol: EVP_EncryptUpdate
    params:
      - [EVP_CIPHER_CTX *, ctx]
      - [unsigned char *, out, { direction: out, slice: { length: outl } }]
      - [int *, outl, { direction: out }]
      - [const unsigned char *, in, { slice: { length: inl } }]
      - [int, inl]
    returns: int
```

### `maxItems`, `maxLength` and `maxDepth`: Limit Large and Nested Values

Hooks run inside the app on every call, so frooky limits how much of a value it decodes:

| Setting     | Limits                                                                                                                                                      | Marker for what is left out                                              |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `maxItems`  | The elements of one array or list, or the entries of one map                                                                                                | `"[truncated at N]"` as the last element, in a map under the key `"..."` |
| `maxLength` | The characters of a text or the bytes of a buffer, also of each one inside another value. In C, the bytes of a `char *` and the code units of a UTF-16 text | `...` at the end                                                         |
| `maxDepth`  | Nested levels. The value itself is level 1, and each array, list, map, object or struct adds one. Numbers, texts and buffers always show                    | `"[max depth reached]"`                                                  |

```yaml
javaClass: android.content.Intent
hooks:
  - method: putExtras
    params:
    - [android.os.Bundle, extras, { maxItems: 20, maxDepth: 2 }]
```

For example, `{ maxItems: 5, maxLength: 500 }` on a `List<String>` shows at most 5 elements with at most 500 characters each, and `maxDepth: 1` on a `List<List<String>>` replaces each inner list by the marker.

In addition, all containers of one value together expand at most 20,000 elements, each container counting as `maxItems` elements. A container beyond that is replaced by `"[max items per value reached]"`. This keeps a list that contains itself from hanging or crashing the app.

Examples: [`maxItems` and `maxLength`](./examples/android/java/04_decoder_settings/01_max_items.yaml), [`maxDepth`](./examples/android/java/04_decoder_settings/02_max_depth.yaml)

### `maxBytesRead`: Limit What `sha256` Reads

A checksum needs all bytes of a value, also those after `maxLength`. `maxBytesRead` is the largest value that frooky reads for it, `1048576` bytes (1 MB) by default. Raise it for larger ones, e.g. a file that the app reads at once:

```yaml
javaClass: java.nio.file.Files
hooks:
  - method: readAllBytes
    returns: { decoder: sha256, maxBytesRead: 16777216 } # 16 MB
```

- **The app waits** while frooky reads and hashes the value: about 2 ms per MB on an iPhone, and 4 to 7 ms on an Android emulator. The copy also takes memory of the app.
- **A larger value** is shown as without the decoder, with a warning.
- **It also limits certificates,** which are far smaller. Everything else that frooky shows only reads what [`maxLength`](#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values) allows.

### `byteFormat`: Choose How Byte Buffers Are Decoded

`byteFormat` decides how byte buffers are shown: Java `byte[]` and `ByteBuffer`, `NSData`, `Foundation.Data`, Swift `[UInt8]`, a `jbyteArray`, and native buffers with the `length` of a `slice` (`void *`, `unsigned char *`, `uint8_t *`, `int8_t *`, and in Swift `UnsafeRawPointer`, `UnsafePointer<UInt8>` and `UnsafePointer<Int8>`).

| `byteFormat`     | Shows                                                                                               | Empty buffer |
| ---------------- | --------------------------------------------------------------------------------------------------- | ------------ |
| `auto` (default) | UTF-8 text if every byte is printable (including tabs and line breaks), else hex, e.g. `"0x00ff41"` | `""`         |
| `hex`            | Always hex                                                                                          | `"0x"`       |
| `string`         | Always text, as [`decoder: string`](#string-decode-bytes-as-text) shows a `byte[]`                  | `""`         |

It is a setting of a file, a hook collection, a hook, a type in `types` or a single value, and also applies to the buffers inside a value, e.g. in a `Bundle`, a `Map` or an `NSDictionary`. `decoder: hex` and `decoder: string` win over it. The bytes of keys, IVs and salts, e.g. `Key.getEncoded()`, are hex unless `types` or the value itself says something else.

```yaml
settings:
  byteFormat: hex

hookCollections:
  - swiftType: Foundation.JSONEncoder
    hooks:
      - encode(_:)
```

Examples: [Java](./examples/android/java/04_decoder_settings/05_byte_format.yaml), [native](./examples/android/native/04_decoder_settings/03_byte_format.yaml), [Objective-C](./examples/ios/objc/04_decoder_settings/04_byte_format.yaml), [Swift](./examples/ios/swift/04_decoder_settings/04_byte_format.yaml)

### `objectId`: Follow an Object

`objectId: true` adds the id of an object next to its value, whatever its decoder shows. It is the same text as the [`objectId`](./output.md#objectid) of the events about this object: in Java its identity hash code, in Objective-C and Swift its address. Compare the two to find every event of an object, e.g. where a key was created and which cipher uses it:

```yaml
hookCollections:
  - javaClass: javax.crypto.spec.SecretKeySpec
    hooks:
      - $init
  - javaClass: javax.crypto.Cipher
    hooks:
      - method: init
        params:
          - [int, opmode]
          - [java.security.Key, key, { objectId: true }]
          - [java.security.spec.AlgorithmParameterSpec, params]
```

The two events, without their other fields and arguments:

```json
{ "javaClass": "javax.crypto.spec.SecretKeySpec", "method": "$init", "objectId": "75da55a" }
{ "javaClass": "javax.crypto.Cipher", "method": "init", "objectId": "8dd038b", "argsIn": [{ "type": "java.security.Key", "name": "key", "value": { "type": "javax.crypto.spec.SecretKeySpec", "value": { "algorithm": "AES", "encoded": "0x000102030405060708090a0b0c0d0e0f", "format": "RAW" } }, "objectId": "75da55a" }] }
```

| Hook        | Has an `objectId`                                                                                                                       |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Java        | An object, or an array of a primitive type                                                                                              |
| Native      | Android: a reference of JNI, e.g. `jobject`, `jclass` or `jstring`. iOS: an `id`, or a value of Core Foundation, e.g. `CFDictionaryRef` |
| Objective-C | An object                                                                                                                               |
| Swift       | An instance of a class, also of an Objective-C class                                                                                    |

- **In the settings of the file, a hook collection or a hook,** it applies to every parameter and return value that is an object. It is off by default, as asking Java for an id takes time.
- **It is about the value itself,** not about the objects in it. A field, a method in `call` or a type in `types` can have the setting too, e.g. `types: { java.security.PrivateKey: { objectId: true } }`.
- **An object without anything to show,** e.g. a `jobject` of JNI, is shown by its class instead of an address, which is another one in each call.
- **Values without an identity** have none: Java primitives and arrays of objects such as `String[]`, Swift structs and enums, native pointers such as `SSL *`, and Objective-C values that are held in the pointer itself, e.g. a short `NSString` or a small `NSNumber`. frooky logs a warning if the setting is on such a parameter or return value itself.
- **Some objects have one without the setting:** the return value of a Java method that [returns its own object](./decoder-resolution.md#a-java-method-that-returns-its-own-object), e.g. of a builder, and [classes that hold no data of the call](./decoders-java.md#fields-text-or-objectid), e.g. a `WebView`.
- **[`--minimal`](./output.md#minimal-output)** keeps it.

[Output](./output.md#objectid) says how long an `objectId` identifies an object.

Examples: [Java](./examples/android/java/03_decoders/06_object_id.yaml), [native](./examples/android/native/03_decoders/07_object_id.yaml), [Objective-C](./examples/ios/objc/03_decoders/04_object_id.yaml), [Swift](./examples/ios/swift/03_decoders/05_object_id.yaml)

## Decoding Doesn't Change the App

frooky should show what an app does, not change it. But a decoder runs inside the app, and a method that only seems to return a value can also create a file, start a request or move a position. The app would then behave differently than without frooky, and the events would show something that never happens otherwise.

**What you ask for** with [`call`](#call-call-methods-of-an-object) or [`elements`](#elements-show-each-element) can change the app. frooky doesn't know what the methods of an app do, so choose them with care.

**What frooky shows on its own** shouldn't change the app, and follows these rules:

1. **It reads fields** where it can. Reading memory runs no code.
2. **It only calls methods of the platform** that return what the object already holds. The developers of frooky check this in the source or the documentation of the platform, which is no guarantee.
3. **It uses code of its own where a call would change something:** it reads the fields behind the method, works on a copy, or restores the state of the object.
4. **It runs one kind of method of the app:** the text of an object, i.e. `toString()` in Java, `-description` in Objective-C and `description` in Swift. By convention, it only returns a text. If the one of your app does more, choose `decoder: fields` for its class in [`types`](#types-decode-all-values-of-a-type).

| Object                          | A direct call would                                                                                  | What frooky does                                                                                         |
| ------------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `Cipher`                        | Choose a provider: `getProvider()` does so before `init()`, which can then reject the key of the app | Reads the field                                                                                          |
| `BluetoothDevice`               | Ask the Bluetooth service: `toString()` does                                                         | Shows its fields                                                                                         |
| `Context`                       | Create a folder: `getCacheDir()` does if it is missing                                               | Only calls `getPackageName()` and `getUserId()`, on the context of Android and not on a class of the app |
| `ByteBuffer`                    | Move its position: `get()` does                                                                      | Reads a duplicate                                                                                        |
| A received `Bundle`             | Unpack it with the wrong class loader, as the app sets it later                                      | Unpacks a copy, without the classes of the app: such a value is `"[not unpacked yet]"`                   |
| `WebSettings`                   | Block the app: `getJavaScriptEnabled()` can wait for a thread that waits for the main thread         | Reads the value from the object of WebView behind it                                                     |
| A cursor                        | Run its query and move it                                                                            | Shows the rows that are loaded, or `"[not read yet]"`                                                    |
| An `Iterator`, an `InputStream` | Use up what can only be read once                                                                    | Doesn't read it                                                                                          |

Every hooked call still takes longer, see [Performance](./performance.md). To change a value on purpose, use [`set`](./set-values.md).

## Decoders of Each Language

What frooky shows without a setting, the types that it knows, and the decoders of one language:

| Page                                                      | Values                                                                             |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| [Decoders for Java Hooks](./decoders-java.md)             | Objects of Java, Kotlin and Android, and own classes                               |
| [Decoders for Native Hooks](./decoders-native.md)         | C types, pointers, arrays and structs, file descriptors, socket addresses, `errno` |
| [Decoders for Objective-C Hooks](./decoders-objc.md)      | Objects of Foundation and own classes, certificates, structs                       |
| [Decoders for Swift Hooks (Preview)](./decoders-swift.md) | Values of Swift, instances of classes, own types                                   |
