# Named Decoders

Small helpers for your hook file, e.g. `hex`, `fields` or `bitmask`. You use them if you want to see a value in another way than frooky decodes it on its own. How frooky chooses a decoder is in the [guide](./README.md).

<!-- TOC -->

- [Overview](#overview)
- [`string`: Decode Bytes as Text](#string-decode-bytes-as-text)
- [`base64`: Decode Base64 Text](#base64-decode-base64-text)
- [`hex`: Decode Bytes and Numbers as Hex](#hex-decode-bytes-and-numbers-as-hex)
- [`sha256`: Decode Bytes as a Checksum](#sha256-decode-bytes-as-a-checksum)
- [`utf16`: Decode UTF-16 Text](#utf16-decode-utf-16-text)
- [`fields`: Choose the Fields to Decode](#fields-choose-the-fields-to-decode)
- [`call`: Call Methods of an Object](#call-call-methods-of-an-object)
- [`elements`: Decode Each Element](#elements-decode-each-element)
- [`nullTerminatedArray`: Decode an Array That Ends With NULL](#nullterminatedarray-decode-an-array-that-ends-with-null)
- [`constant` and `bitmask`: Decode Named Constants](#constant-and-bitmask-decode-named-constants)
  - [How `bitmask` Compares](#how-bitmask-compares)
  - [A Map of Constants](#a-map-of-constants)
  - [Java Hooks: The Constants of a Class](#java-hooks-the-constants-of-a-class)
  - [Java Hooks: Constants With the Same Value](#java-hooks-constants-with-the-same-value)
  - [iOS Hooks: Apple's Enums](#ios-hooks-apples-enums)
  - [Constants of System Calls](#constants-of-system-calls)
- [`fd`: Decode a File Descriptor](#fd-decode-a-file-descriptor)

<!-- /TOC -->

## Overview

Each named decoder does one thing, and works on every value that it fits. You can use it in two places:

- **[`types`](./README.md#types-decode-all-values-of-a-type)** at the top of the hook file: for every value of a type
- **[`decoder`](./README.md#decoder-override-the-default-decoder)** at a parameter or return value: for this one value

```yaml
types:
  "byte[]": { decoder: hex } # every `byte[]` as hex ...

hookCollections:
  - javaClass: javax.crypto.Cipher
    hooks:
      - method: doFinal
        params:
          - ["byte[]", input, { decoder: string }] # ... but this one as text
```

frooky uses most of them itself too, e.g. `call` for a `KeySpec`, and `fd` for [known functions](../hook-declaration.md#known-functions) such as `read`. Some examples on this page only declare such a function to show a decoder: in a hook file, its name is enough. This table has all named decoders:

| Decoder                                                                           | Java |   Native   |    ObjC    | Swift (preview) | Shows                                                                          |
| --------------------------------------------------------------------------------- | :--: | :--------: | :--------: | :-------------: | ------------------------------------------------------------------------------ |
| [`string`](#string-decode-bytes-as-text)                                          |  ✅  |     ✅     |     ✅     |       ✅        | Bytes as text, and any object by its text                                      |
| [`base64`](#base64-decode-base64-text)                                            |  ✅  |     ✅     |     ✅     |       ✅        | Base64 text or bytes as the bytes it encodes                                   |
| [`hex`](#hex-decode-bytes-and-numbers-as-hex)                                     |  ✅  |     ✅     |     ✅     |       ✅        | Bytes or a number as hex                                                       |
| [`sha256`](#sha256-decode-bytes-as-a-checksum)                                    |  ✅  |     ✅     |     ✅     |       ✅        | A checksum in place of the bytes                                               |
| [`constant`](#constant-and-bitmask-decode-named-constants)                        |  ✅  |     ✅     |     ✅     |       ✅        | An integer as the name of its constant                                         |
| [`bitmask`](#constant-and-bitmask-decode-named-constants)                         |  ✅  |     ✅     |     ✅     |       ✅        | Combined flags in an integer as the names of those that are set                |
| [`fields`](#fields-choose-the-fields-to-decode)                                   |  ✅  | ✅ structs |     ✅     |       ✅        | The fields of an object or a struct that you name                              |
| [`elements`](#elements-decode-each-element)                                       |  ✅  |     ✅     |     ✅     |       ✅        | Each element of a list, an array or a map. **Can run code of the app**         |
| [`call`](#call-call-methods-of-an-object)                                         |  ✅  |     ❌     |     ✅     |     ⚠️ some     | What methods of an object return, e.g. `isExpired()`. **Runs code of the app** |
| [`utf16`](#utf16-decode-utf-16-text)                                              |  ❌  |     ✅     | ✅ C types |       ❌        | A pointer as a UTF-16 string                                                   |
| [`nullTerminatedArray`](#nullterminatedarray-decode-an-array-that-ends-with-null) |  ❌  |     ✅     | ✅ C types |       ❌        | A pointer to pointers as an array that ends at a NULL pointer                  |
| [`fd`](#fd-decode-a-file-descriptor)                                              |  ❌  |     ✅     | ✅ C types |       ❌        | An `int` file descriptor as the file, socket or pipe it refers to              |

**On a list, a map or an array,** a decoder applies to each element, unless it fits the whole value. In Java and Objective-C, `string` takes the text of a whole list or map. To decode each text in it, use `types`, e.g. `java.lang.String: { decoder: string }`.

**In C,** `string`, `base64`, `hex` and `sha256` read a whole [array](./native.md#pointers-and-arrays) as one buffer, except an array of pointers, where they decode each element. `string` stops at the first NUL byte, also in an array, e.g. a `char[16]`. A pointer doesn't say how much it points to, so without a `length` in a [`slice`](./settings.md#slice-decode-only-the-part-with-the-data), it depends on its type:

| Pointer without a `length`                         | `string`, `base64`  | `hex`               | `sha256`            |
| -------------------------------------------------- | ------------------- | ------------------- | ------------------- |
| `char *`, or UTF-16, e.g. `char16_t *`             | Up to the NUL       | Up to the NUL       | Up to the NUL       |
| A [known struct](./native.md#known-structs)        | Up to the NUL       | The whole struct    | The whole struct    |
| `void *`, `uint8_t *`, `unsigned char *`, `FILE *` | Up to the NUL       | ❌ needs a `length` | ❌ needs a `length` |
| A number, e.g. `int *` or `double *`               | ❌ needs a `length` | This number         | ❌ needs a `length` |

**If a decoder doesn't fit a value,** frooky logs a warning, and the next [level](./README.md#how-frooky-chooses-a-decoder) decides, e.g. the event shows the address of the `void *`. It doesn't show a part of a buffer as if it were all of it.

**On a return value,** every named decoder works too, e.g. `returns: { decoder: base64 }`. A [native hook](../hook-declaration.md#parameters-and-return-values) also needs the type.

The name of a decoder has only letters and digits, e.g. `hex` or `utf16`. A name with a `/`, e.g. `acme/jwt`, is reserved for decoders that frooky doesn't include. frooky doesn't support them yet, so it rejects such a name. The names that start with `frooky/` are reserved for the frooky project.

## `string`: Decode Bytes as Text

**Fits:** bytes, numbers, and any object by its text, e.g. its `toString()`.

Decodes bytes as UTF-8. Bytes that aren't valid UTF-8, and ASCII text with control characters, e.g. a NUL byte, are shown as ASCII with `.` for each byte that isn't printable, except tabs and line breaks. If only the first or the last character is cut, e.g. in a part of a stream, only its bytes are shown as `.`. A number or a boolean is shown as text, e.g. `"255"` or `"true"`.

```yaml
module: libreceiveFundamentalReference.so
hooks:
  - symbol: send_message
    params:
      - [const void *, buf, { slice: { length: len }, decoder: string }]
      - [int, len]
```

This decodes `buf` as `"Hello frooky"`.

## `base64`: Decode Base64 Text

**Fits:** text and bytes. In Java, also a `StringBuilder` and any other `CharSequence`. It doesn't fit a number or the text that describes an object, e.g. the name of an enum or the path of a `File`.

Decodes standard and URL-safe base64, with or without padding. Whitespace is ignored. The result is shown as text if it is printable UTF-8, otherwise as hex. If a text isn't base64, frooky logs a warning and the next [level](./README.md#how-frooky-chooses-a-decoder) decides.

**Only use it where you know that the text is base64:** frooky can't tell, as many words are valid base64 too. For example, `"password"` is decoded as `"0xa5ab2cc28add"`. So name it at one parameter, not for every `String` in `types`.

```yaml
javaClass: android.util.Base64
hooks:
  - method: decode
    params:
      - [java.lang.String, str, { decoder: base64 }]
      - [int, flags]
```

This decodes `"SGVsbG8gZnJvb2t5"` as `"Hello frooky"`, and the base64 of binary data as e.g. `"0x000102030405"`.

## `hex`: Decode Bytes and Numbers as Hex

**Fits:** bytes, text and numbers, and in C the memory behind a pointer if its size is known, e.g. a whole struct, see [Overview](#overview).

Decodes bytes as one hex string, e.g. `"0x48656c6c6f"`, and a number by the bits of its type: `-1` is `"0xffffffff"` as an `int` and `"0xff"` as a `byte`. A `float` or `double` is shown as its IEEE 754 bits, e.g. `1.5` as a `float` is `"0x3fc00000"`. `true` is `"0x1"`. A negative `BigInteger` stays a number, as its bytes are also those of a positive one.

```yaml
javaClass: java.io.FileOutputStream
hooks:
  - method: write
    params:
      - ["byte[]", b, { decoder: hex }]
```

This decodes the bytes of `"Hello frooky"` as `"0x48656c6c6f2066726f6f6b79"`.

Examples for `string`, `base64` and `hex`: [Java](../examples/android/java/03_decoders/03_named_decoders.yaml), [native](../examples/android/native/03_decoders/01_strings_and_buffers.yaml), [Objective-C](../examples/ios/objc/03_decoders/02_named_decoders.yaml), [Swift](../examples/ios/swift/03_decoders/03_named_decoders.yaml)

## `sha256`: Decode Bytes as a Checksum

**Fits:** the same as `hex`, but not a number.

Decodes bytes as a checksum: the SHA-256 of all bytes of a text or a buffer, also of those after `maxLength`. frooky calculates it, not the app, and the bytes can't be restored from it. Use it to find a known key or file, which you hash with `sha256sum` on your computer, or to compare large buffers.

- If the data comes in several calls, each event has the checksum of its part.
- In C, a buffer needs its length, e.g. `{ slice: { length: len } }`, see [Overview](#overview).
- If the buffer is larger than its data, add a [`slice`](./settings.md#slice-decode-only-the-part-with-the-data), or the bytes after the data count too.
- A value of more than [`maxBytesRead`](./settings.md#maxbytesread-limit-what-sha256-reads) gets no checksum, as the one of a part would be wrong.
- A `java.security.Key` is an object and not bytes, so `sha256` doesn't fit it, and the event shows the key itself. Hash what its getter returns: `{ decoder: { call: [[getEncoded, sha256, { decoder: sha256 }]] } }`.

```yaml
javaClass: java.security.MessageDigest
hooks:
  - method: update
    params:
      - ["byte[]", input, { decoder: sha256 }]
```

This decodes the bytes of `"Hello frooky"` as `"8d038d384e5cd7101da9bba52fa14464634bbe28f52f2b018ea03d074014f49a"`.

Examples: [Java](../examples/android/java/03_decoders/03_named_decoders.yaml), [native](../examples/android/native/03_decoders/12_java_strings_and_byte_arrays.yaml)

## `utf16`: Decode UTF-16 Text

A pointer to `char16_t` or `UChar` is decoded as UTF-16 text, as is one to `jchar` on Android and to `unichar` or `UniChar` on iOS. For other types, e.g. `uint16_t *` or `void *`, use `decoder: utf16`. UTF-16 is used e.g. by JNI (`GetStringChars`, `NewString`), Binder, ICU and the SQLite functions with `16` in their name.

Without a `length` in a [`slice`](./settings.md#slice-decode-only-the-part-with-the-data), the text ends at a 0 code unit. JNI strings have no terminator, so they need a `length`:

```yaml
module: libreceiveString.so
hooks:
  - symbol: receive_utf16
    params:
      - [const char16_t *, s, { slice: { length: len } }]
      - [int, len]
```

`length` counts what the pointer points to: code units for `char16_t *` or `uint16_t *`, bytes for `void *`, `char *` or `uint8_t *`, as in [`sqlite3_bind_text16`](https://sqlite.org/c3ref/bind_blob.html):

```yaml
module: libsqlite.so
hooks:
  - symbol: sqlite3_bind_text16
    params:
      - [sqlite3_stmt *, stmt]
      - [int, index]
      - [const void *, value, { decoder: utf16, slice: { length: n } }]
      - [int, n]
    returns: int
```

`maxLength` counts code units and never cuts a character that takes two of them, such as an emoji. `wchar_t` has 4 bytes on Android and iOS, so it isn't UTF-16: a `wchar_t *` is decoded as its address.

See [`01_strings_and_buffers.yaml`](../examples/android/native/03_decoders/01_strings_and_buffers.yaml).

## `fields`: Choose the Fields to Decode

Decodes the fields that you name, in this order, of a Java or Objective-C object, a C struct or a Swift value. Use it for a value with many fields, or for one that frooky decodes in another way:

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
{
  "type": "android.content.pm.PackageInfo",
  "value": {
    "packageName": "value_passing_java.frooky.target.app",
    "version": "1.0",
    "applicationInfo": { "targetSdkVersion": 37 }
  }
}
```

| Form                            | Shows                                                                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `versionName`                   | The field `versionName`                                                                                                         |
| `[versionName, version]`        | The field `versionName` under another name                                                                                      |
| `[key, { decoder: hex }]`       | The field with settings of its own: `decoder`, `maxLength`, `maxItems`, `maxDepth`, `maxBytesRead`, `byteFormat` and `objectId` |
| `[mKey, key, { decoder: hex }]` | Both                                                                                                                            |
| `"m*"`                          | All fields whose name matches. `*` matches any characters                                                                       |

- **One field** needs no list: `{ fields: token }`. It is shown as `{ "token": ... }` too.
- **`decoder: fields`** decodes all of them.
- **A field that is `null`** is shown if the hook file chooses the fields. Where frooky chooses them, e.g. for an `Intent`, it leaves such a field out.
- **A field that is named twice** is shown once, as the first one says: `[[key, { decoder: hex }], "*"]` shows all fields, and `key` as hex.
- **If a subclass declares a field that a superclass has too,** the object has both, which is common in an obfuscated app. `fields: a` shows both, the one of the superclass with its class: `{ "a": 1, "com.example.Base.a": 2 }`. To choose only that one, write the full name.
- **A field that doesn't exist** is left out with a warning, which lists the fields of the value. So a wrong name tells you the right ones.
- **Which fields a value has:** see [Java](./java.md#objects-and-fields), [Objective-C](./objc.md#objects-and-fields), [Swift](./swift.md#objects-and-fields), and [structs](./native.md#structs) of C.
- **With `call`:** on an object, `fields` can be combined with [`call`](#call-call-methods-of-an-object), e.g. `{ fields: [path], call: [exists] }`.

Examples: [Java](../examples/android/java/03_decoders/08_fields_and_call.yaml), [native](../examples/android/native/03_decoders/11_types_with_settings.yaml), [Objective-C](../examples/ios/objc/03_decoders/07_fields.yaml), [Swift](../examples/ios/swift/03_decoders/08_fields.yaml)

## `call`: Call Methods of an Object

Calls the methods that you name and decodes what they return. It is for what no field has, e.g. a value that the object calculates:

```yaml
javaClass: java.io.FileOutputStream
hooks:
  - method: $init
    params:
      - [java.io.File, file, { decoder: { fields: [path], call: [exists, [length, size]] } }]
      - [boolean, append]
```

```json
{
  "type": "java.io.File",
  "name": "file",
  "value": {
    "path": "/data/user/0/value_passing_java.frooky.target.app/files/session.txt",
    "exists": true,
    "size": 12
  }
}
```

`exists` and `length` tell whether the app overwrites a file, and how large it was. A `File` has only its `path` in a field.

> [!WARNING]
> **`call` can change what the app does.** frooky runs the method in the app, on the thread of the hooked call and before the app goes on. A method that looks harmless can create a file, open a connection, count something, wait for a lock or throw. **Use it with care:**
>
> - Prefer [`fields`](#fields-choose-the-fields-to-decode) if a field has the value: reading it runs no code.
> - Name the methods, and look at what they do. A pattern such as `"get*"` also calls those that you don't know.
> - If the app behaves differently with frooky than without it, remove `call` first.

**Only methods without arguments** can be called. frooky doesn't know what to pass to any other, so it leaves such a method out with a warning.

| Form                                             | Calls                                                                       |
| ------------------------------------------------ | --------------------------------------------------------------------------- |
| `call: exists`                                   | This method. The event has it as `{ "exists": ... }`                        |
| `call: [exists, length]`                         | Both                                                                        |
| `[length, size]` in the list                     | The method, shown under another name: `call: [[length, size]]`              |
| `[getKey, { decoder: hex }]`                     | The method, with [settings](#fields-choose-the-fields-to-decode) of its own |
| `[getParentFile, { decoder: { call: exists } }]` | A method of what the first one returns                                      |
| `"get*"`                                         | Several methods, see below                                                  |

| Hooks           | What can be called                                                                                                                                                                                                                                 | A pattern selects                                                                                                                                                                                   |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Java            | Every method without arguments that returns something, also a private one                                                                                                                                                                          | Public methods that start with `get`, `is` or `has`. frooky only leaves out a few that can change the object or wait, e.g. `getAndIncrement()`, `get()` and `hasNext()`: others can still change it |
| Native          | Nothing, as a struct has no methods                                                                                                                                                                                                                | -                                                                                                                                                                                                   |
| Objective-C     | Every method without arguments that returns something, e.g. `HTTPMethod` of an `NSURLRequest`, except those that manage memory, e.g. `release`, or return an object that the caller has to free, e.g. `copyItems` or `newItem`                     | The properties of the class                                                                                                                                                                         |
| Swift (preview) | What Objective-C can call too: the methods of a type that is a class there, e.g. `host` of a `URL`, but not of a `Data` or a `String`, and those marked with `@objc`. Others would need new code in the app, which iOS forbids without a jailbreak | The properties of the class in Objective-C                                                                                                                                                          |

- **The name in the event** is the one that you write: `getHost`, not `host`.
- **`toString`, `hashCode` and `getClass`** can be called on every object in a Java hook, also if its class only inherits them.
- **A property of Kotlin** has a method in Java: `val token` is `getToken`, and `val isAdmin` is `isAdmin`. A private one only has the field.
- **A method that doesn't exist** or needs arguments is left out with a warning, which lists methods that you can call.
- **A Java method that throws** is shown as `null`. If nothing that you name can be read, frooky logs a warning and the next [level](./README.md#how-frooky-chooses-a-decoder) decides. **An Objective-C method that raises an exception can end the app.**
- **A field and a method with the same name** need another name for one of them: `{ fields: [[isAdmin, field]], call: isAdmin }`.

Examples: [Java](../examples/android/java/03_decoders/08_fields_and_call.yaml), [Objective-C](../examples/ios/objc/03_decoders/06_call.yaml), [Swift](../examples/ios/swift/03_decoders/07_call.yaml)

## `elements`: Decode Each Element

Decodes each element of a list, a set or an array, and the entries of a map. frooky does this without a decoder for most values, so `elements` is only for those that it decodes in another way:

| Value                                                                        | Without `elements`                                                                                                      |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| A collection of the app, see the next table                                  | By its [`toString()`](./java.md#objects-and-fields) or [`-description`](./objc.md#objects-and-fields), or by its fields |
| A `char[]` or a `java.nio.file.Path`                                         | As text                                                                                                                 |
| An `unsigned char *` with the `length` of a `slice`, or a `[UInt8]` of Swift | As text or hex                                                                                                          |

For a collection, it matters whose code returns its elements. Without `elements`, frooky only decodes them if that runs no code of the app. For example in Java:

| Collection                                                                                 | Whose code returns the elements                        | Needs `elements` |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------ | :--------------: |
| `ArrayList`, `HashMap`, or a `listOf(...)` of Kotlin                                       | Android or Kotlin                                      |        ❌        |
| `class Users extends ArrayList<User> {}` of Java, which overrides nothing                  | Android, as it is inherited                            |        ❌        |
| The same in Kotlin: `class Users : ArrayList<User>()`                                      | The app, as the compiler adds methods such as `size()` |        ✅        |
| `class Users : ArrayList<User>()` that overrides `get()` or `iterator()`                   | The app                                                |        ✅        |
| `class Headers : Map<String, String>` with its own code                                    | The app                                                |        ✅        |
| A collection of a library in the app, e.g. `Headers` of OkHttp or `ImmutableList` of Guava | The library, which counts as the app                   |        ✅        |

In Objective-C, every collection class of the app needs `elements`.

```yaml
javaClass: org.owasp.mastestapp.MastgTest
hooks:
  - method: receiveHeaders
    params:
      - [org.owasp.mastestapp.Headers, headers, { decoder: elements }]
```

This decodes a map of the app as `{ "Accept": { "type": "java.lang.String", "value": "application/json" } }`.

See [`08_fields_and_call.yaml`](../examples/android/java/03_decoders/08_fields_and_call.yaml).

## `nullTerminatedArray`: Decode an Array That Ends With NULL

Decodes a pointer to pointers as an array that ends at a NULL pointer. For example, [`execve`](https://www.man7.org/linux/man-pages/man2/execve.2.html) passes arrays that end with a NULL pointer and have no count:

```yaml
module: libc.so
hooks:
  - symbol: execve
    params:
      - [const char *, path]
      - ["char *const []", argv, { decoder: nullTerminatedArray }]
      - ["char *const []", envp, { decoder: nullTerminatedArray, maxItems: 20 }]
    returns: int
```

`argv` is decoded as e.g. `["ls", "-l", "/sdcard"]`. Without `nullTerminatedArray`, it would be only `"ls"`. An `execve` that succeeds never returns, so it can only have an event with [`returns: void`](../hook-declaration.md#known-functions).

See [`02_pointers_and_arrays.yaml`](../examples/android/native/03_decoders/02_pointers_and_arrays.yaml).

## `constant` and `bitmask`: Decode Named Constants

**Fits:** integers, also in an object such as an `Integer` or an `NSNumber`, but no `float` or `double`.

Both decode an integer to the names of constants. The API decides which one fits:

- **`constant`** if the value is one of several, e.g. the mode of `Cipher.init()`.
- **`bitmask`** if the value combines flags with `|`, e.g. the flags of an `Intent`. See [How `bitmask` Compares](#how-bitmask-compares).

> [!WARNING]
> **frooky only decodes.** The app only passes a number, and different constants can have the same one. frooky can show a constant with this value, but can't know if the app used this one. Look up in the documentation of the API which constants the parameter takes, and choose only those. This applies to `constant` and `bitmask`.

| Decoder    | Decodes an integer as                                                                      | Without a match                                     |
| ---------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| `constant` | The name of the constant with this value, e.g. `"ENCRYPT_MODE"`                            | The value                                           |
| `bitmask`  | A list of the constants whose bits are set, e.g. `["PERMISSION_READ", "PERMISSION_SHARE"]` | Bits without a name as one hex text, e.g. `"0x100"` |

**If several constants have the value,** frooky can't know which one is meant. It shows the value as if it had no name, and logs a warning when it installs the hook. A [filter](../event-filters.md#how-values-are-compared) with the name of one of them still works, as it compares the number.

The names come from one of these sources:

| Source                                                           | Hooks                             | Example                                          |
| ---------------------------------------------------------------- | --------------------------------- | ------------------------------------------------ |
| [A map in the `decoder`](#a-map-of-constants)                    | All                               | `{ decoder: { constant: { AF_INET: 2 } } }`      |
| [The constants of a class](#java-hooks-the-constants-of-a-class) | Java                              | `{ decoder: { constant: { names: "*_MODE" } } }` |
| [An enum of Apple's](#ios-hooks-apples-enums) ¹                  | Objective-C, Swift, native on iOS | `[LAPolicy, policy]`                             |
| [Constants of system calls](#constants-of-system-calls)          | Native, Objective-C               | `{ decoder: { bitmask: openFlags } }`            |

¹ frooky knows about 2,700 enums, taken automatically from the headers of the iOS SDK.

Swift's own enums are shown by name without a decoder. A list, an array or a pointer to integers is decoded number by number, e.g. the `int` of an `int *`. A `char *` is a text, so frooky doesn't take its first character as a number.

### How `bitmask` Compares

Each flag is one bit of the value, or several. frooky compares the bits of each constant with those of the value: if all of them are set, the event has the name. The bits that are left have no name, and are shown as hex.

For example, this is `0x10000003` with the constants `FLAG_GRANT_*` of `Intent`. A `.` is a bit that the constant doesn't have:

```text
value 0x10000003                       0001 0000 0000 0000 0000 0000 0000 0011

FLAG_GRANT_READ_URI_PERMISSION         .... .... .... .... .... .... .... ...1   set
FLAG_GRANT_WRITE_URI_PERMISSION        .... .... .... .... .... .... .... ..1.   set
FLAG_GRANT_PERSISTABLE_URI_PERMISSION  .... .... .... .... .... .... .1.. ....   not set
FLAG_GRANT_PREFIX_URI_PERMISSION       .... .... .... .... .... .... 1... ....   not set

left                                   ...1 .... .... .... .... .... .... ....   no name: 0x10000000
```

```json
["FLAG_GRANT_READ_URI_PERMISSION", "FLAG_GRANT_WRITE_URI_PERMISSION", "0x10000000"]
```

This is the same for every source of the constants and in every kind of hook.

- **Bits without a name** are shown together as one hex text at the end.
- **A constant with several bits** wins over those that it includes. On Android, `O_SYNC` includes `O_DSYNC`, so only `O_SYNC` is shown.
- **A constant with the value `0`** is only shown if no bit is set.

**`bitmask` is for flags, not for numbers.** Some APIs also keep a number in a few of the bits, e.g. the level of file protection in Apple's `NSDataWritingOptions`. A number that has a name is shown correctly. One without a name can be shown as several constants that together have the same bits, e.g. level 6 as the levels 2 and 4:

```text
level 6   0110   no name
level 2   0010   set
level 4   0100   set
```

If two names in an event exclude each other, look at the value with `decoder: hex`.

### A Map of Constants

```yaml
module: libreceiveFundamentalValue.so
hooks:
  - symbol: set_permissions
    params:
      - [unsigned int, permissions, { decoder: { bitmask: { PERMISSION_READ: 0x1, PERMISSION_WRITE: 0x2, PERMISSION_SHARE: 0x4 } } }]
```

An integer is compared by the bits of its type, so `0x80000000` matches the `int` `-2147483648`, but not a `long`. If two constants in the map have the same value, leave out the one that isn't meant. In Java hooks, a map is useful if no class declares the constants, or if the app is obfuscated.

See [`04_constants_and_bitmasks.yaml`](../examples/android/native/03_decoders/04_constants_and_bitmasks.yaml).

### Java Hooks: The Constants of a Class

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

- **Inherited constants are included:** frooky reads the `static final` fields of the class, then those of its superclasses and interfaces. With [`includeSubclasses: true`](../hook-declaration.md#subclasses-and-interfaces), it starts at the `javaClass` of the collection, e.g. `PackageManager`, and not at the hooked subclass, e.g. `ApplicationPackageManager`.
- **To name the constant in every overload** without declaring each one, set the decoder for its type in [`types`](./README.md#types-decode-all-values-of-a-type), e.g. `int: { decoder: { constant: { names: "*_MODE" } } }` in a file that only hooks `Cipher.init`. It applies to every `int` in the file.
- **Use `names` if several constants have the same value,** see [below](#java-hooks-constants-with-the-same-value).
- **Only fields of the value's type are used,** e.g. `int` fields for an `int`. `String` constants are never matched.
- **The class** is searched in the app's default class loader, then in the one of the hooked class. If it isn't found or has no matching field, frooky logs a warning and shows the number.

Other common flags:

| Parameter                                | `bitmask`                                                                                     |
| ---------------------------------------- | --------------------------------------------------------------------------------------------- |
| `flags` of `Intent.setFlags()`           | `{ names: "FLAG_GRANT_*" }`, `{ names: "FLAG_ACTIVITY_*" }` or `{ names: "FLAG_RECEIVER_*" }` |
| The return value of `Intent.getFlags()`  | The same                                                                                      |
| `flags` of `PendingIntent.getActivity()` | `{ names: "FLAG_*MUTABLE" }`                                                                  |
| `flags` of `Context.registerReceiver()`  | `{ class: android.content.Context, names: "RECEIVER_*EXPORTED" }`                             |
| `flags` of `Window.setFlags()`           | `{ class: android.view.WindowManager.LayoutParams, names: "FLAG_*" }`                         |

The flags that a pattern leaves out are shown as one hex text. To name all of them, use a [map](#a-map-of-constants).

See [`03_named_decoders.yaml`](../examples/android/java/03_decoders/03_named_decoders.yaml).

### Java Hooks: Constants With the Same Value

frooky looks up a value in a list of constants, and only shows a name if exactly one of them has this value. Otherwise it shows the number, and logs a warning when it installs the hook. `names` makes the list shorter, and the lookup stays the same.

For example, [`Cipher`](https://developer.android.com/reference/javax/crypto/Cipher#constants_1) has two groups of constants with the same values, and only the parameter says which group is meant:

| `decoder`                           | List of constants                                                                                                   | `1` is shown as  |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `constant`                          | `DECRYPT_MODE` 2, `ENCRYPT_MODE` 1, `PRIVATE_KEY` 2, `PUBLIC_KEY` 1, `SECRET_KEY` 3, `UNWRAP_MODE` 4, `WRAP_MODE` 3 | `1`              |
| `{ constant: { names: "*_MODE" } }` | `DECRYPT_MODE` 2, `ENCRYPT_MODE` 1, `UNWRAP_MODE` 4, `WRAP_MODE` 3                                                  | `"ENCRYPT_MODE"` |
| `{ constant: { names: "*_KEY" } }`  | `PRIVATE_KEY` 2, `PUBLIC_KEY` 1, `SECRET_KEY` 3                                                                     | `"PUBLIC_KEY"`   |

So choose the group of each parameter with `names`:

```yaml
hookCollections:
  - javaClass: javax.crypto.Cipher
    hooks:
      - method: init
        params:
          - [int, opmode, { decoder: { constant: { names: "*_MODE" } } }]
          - [java.security.Key, key]
      - method: unwrap
        params:
          - ["byte[]", wrappedKey]
          - [java.lang.String, wrappedKeyAlgorithm]
          - [int, wrappedKeyType, { decoder: { constant: { names: "*_KEY" } } }]
```

- **The other values keep their names:** in `Cipher`, only `UNWRAP_MODE` is `4`, so `constant` names it also without `names`.
- **`bitmask` compares each flag in the same way,** and shows one that several constants have as hex. `FLAG_ACTIVITY_NEW_TASK` and `FLAG_RECEIVER_FOREGROUND` of `Intent` are both `0x10000000`, so `FLAG_*` can't name it, but `FLAG_ACTIVITY_*` and `FLAG_RECEIVER_*` can. `FLAG_ACTIVITY_*` still logs a warning, as `0x80000` has two names in it.
- **Private and hidden constants count too.** `FLAG_*` of `PendingIntent` doesn't name `FLAG_MUTABLE`, as Android has a hidden `FLAG_MUTABLE_UNAUDITED` with the same value. `FLAG_*MUTABLE` does.
- **An `Intent` that frooky decodes on its own** has the names of activity flags, also if it is a broadcast.

### iOS Hooks: Apple's Enums

An iOS app only has the numbers of a C enum. frooky has the names and values of the enums and options in the iOS SDK, and shows them if the hook declares the type:

```yaml
objcClass: LAContext
hooks:
  - method: "-canEvaluatePolicy:error:"
    params:
      - [LAPolicy, policy]      # "LAPolicyDeviceOwnerAuthenticationWithBiometrics"
      - [NSError **, error, { direction: out }]
```

This also works in native and Swift hooks, and for the `returns` of a native hook. Name the enum where the type is only an integer, e.g. in an app's own method, and for the return value of an Objective-C method, as its `returns` has no type:

```yaml
module: MyApp
hooks:
  - offset: 0x1a2b4
    params:
      - [long, policy, { decoder: { constant: { enum: LAPolicy } } }]
```

- **Options** that can be combined, e.g. `NSDataWritingOptions`, are shown as a list, see [How `bitmask` Compares](#how-bitmask-compares). Where you name the enum, use `bitmask` for them instead of `constant`: `{ decoder: { bitmask: { enum: NSDataWritingOptions } } }`.
- **To get the number,** declare the integer type that the enum has in the SDK, e.g. `NSInteger` for `LAPolicy`. In a Swift hook, where the type has to fit the method, use `decoder: hex` instead.
- **Names:** the enum is written as in C (`NSURLRequestCachePolicy`) or in Swift (`URLRequest.CachePolicy`), and the constants are shown as in C. A Swift name that could also be a type of the app, e.g. `TextAlignment`, isn't taken for Apple's: use the C name.
- **Swift hooks** show the names also without `params` and for the return value. But an enum inside another value, e.g. in a list, keeps its number.
- **Constants with the same value:** most are two names of the same thing, e.g. a renamed constant, and frooky shows one of them. In a few enums they mean different things, and the value stays a number, or hex in a list of options. For example, `1` is `UIStackViewAlignmentLeading` in a vertical stack view, but `UIStackViewAlignmentTop` in a horizontal one. If you know which one is meant, write a [map](#a-map-of-constants).
- **Known enums** are those that the iOS SDK declares with `NS_ENUM`, `NS_OPTIONS`, `CF_ENUM` and `CF_OPTIONS`, and most plain C enums whose type has a name, e.g. `CCAlgorithm` of CommonCrypto. A hook file that names another one with `enum` is rejected: write a map instead.
- **With the plain `frida` CLI,** i.e. with the [standalone agent](../../frooky/agent/README.md#standalone-build) and without the `frooky` command, a Swift hook only shows the names for the types that its `params` declare or a `decoder` names, and a number for all others.

See [`05_constants_and_bitmasks.yaml`](../examples/ios/swift/08_stripped_apps/05_constants_and_bitmasks.yaml). [Under the Hood](../under-the-hood/decoders.md#names-of-apples-enums) explains where the names come from.

### Constants of System Calls

frooky knows the names and values of these constants, and uses them for the [functions that it knows](../hook-declaration.md#known-functions), e.g. `open`. If you declare a function yourself, write e.g. `openFlags` instead of a map:

| `decoder`                    | For                                       | Example                              |
| ---------------------------- | ----------------------------------------- | ------------------------------------ |
| `{ bitmask: openFlags }`     | `flags` of `open`, `openat`               | `["O_WRONLY", "O_CREAT", "O_TRUNC"]` |
| `{ bitmask: mmapProt }`      | `prot` of `mmap`, `mprotect`              | `["PROT_READ", "PROT_EXEC"]`         |
| `{ bitmask: mmapFlags }`     | `flags` of `mmap`                         | `["MAP_PRIVATE", "MAP_ANONYMOUS"]`   |
| `{ bitmask: dlopenFlags }`   | `flags` of `dlopen`, `android_dlopen_ext` | `["RTLD_NOW", "RTLD_GLOBAL"]`        |
| `{ constant: socketDomain }` | `domain` of `socket` (one constant)       | `"AF_INET6"`                         |
| `{ bitmask: socketType }`    | `type` of `socket`                        | `["SOCK_STREAM", "SOCK_CLOEXEC"]`    |

The values are those of the platform and, on Android, of the app's architecture, as a few `O_*` flags differ between ARM64 and x86_64. For iOS, see also [Apple's Enums](#ios-hooks-apples-enums). frooky [blocks](../app-stability.md#blocked-functions) a hook on `mmap` itself, and on Android one on `dlopen`: use their constants for another function that takes the same flags.

```yaml
module: libc.so
hooks:
  - symbol: openat
    params:
      - [int, dirfd]
      - [const char *, path]
      - [int, flags, { decoder: { bitmask: openFlags } }]
      - [mode_t, mode]
    returns: [int, { decoder: fd }]
```

See [`04_constants_and_bitmasks.yaml`](../examples/android/native/03_decoders/04_constants_and_bitmasks.yaml).

## `fd`: Decode a File Descriptor

`decoder: fd` decodes an `int` file descriptor as the file, socket or pipe that it refers to, also each one of an `int[2]`. It doesn't fit a `double` or a text:

```json
{ "fd": 42, "path": "/data/user/0/org.example.app/files/token.txt" }
```

Sockets also have their family, type and addresses:

```json
{
  "fd": 57,
  "path": "socket:[123456]",
  "family": "AF_INET",
  "socketType": "SOCK_STREAM",
  "local": "10.0.2.16:41234",
  "peer": "192.0.2.1:443"
}
```

- `local` and `peer` are `IP:port`, `[IPv6]:port` or the path of a Unix socket, which starts with `@` in Android's abstract namespace. They are `null` without an address, e.g. `peer` before `connect`, and for other families, e.g. `AF_NETLINK`.
- Other kinds only have a `path`, e.g. `pipe:[678]`.
- On iOS, the `path` of a socket and a pipe is `null`.
- `path` is also `null` for a negative or closed descriptor. Decode the one that `close` gets on entry, the default.

```yaml
module: libc.so
hooks:
  - symbol: read
    params:
      - [int, fd, { decoder: fd }]
      - [void *, buf, { direction: out, slice: { length: $ret }, decoder: string }]
      - [size_t, count]
    returns: ssize_t
```

See [`03_file_descriptors.yaml`](../examples/android/native/03_decoders/03_file_descriptors.yaml).
