# Decoder Settings

The settings that say when, how much and in which form a value is decoded, and what is added to it. [All Settings](../hook-files.md#all-settings) has their defaults and where each one is allowed, and [Settings Precedence](../hook-files.md#settings-precedence) says which level wins.

<!-- TOC -->

- [`direction`: Declare the Time of Decoding](#direction-declare-the-time-of-decoding)
- [`slice`: Decode Only the Part With the Data](#slice-decode-only-the-part-with-the-data)
- [`maxItems`, `maxLength` and `maxDepth`: Limit Large and Nested Values](#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values)
- [`maxBytesRead`: Limit What `sha256` Reads](#maxbytesread-limit-what-sha256-reads)
- [`byteFormat`: Choose How Byte Buffers Are Decoded](#byteformat-choose-how-byte-buffers-are-decoded)
- [`objectId`: Follow an Object](#objectid-follow-an-object)
- [`errno`: Add the Error Code of a Failed Call](#errno-add-the-error-code-of-a-failed-call)

<!-- /TOC -->

## `direction`: Declare the Time of Decoding

By default, an argument is decoded when the function or method is called. Buffers and arrays are often filled by it, so they must be decoded later:

| `direction`    | Decoded on                         | In the event           |
| -------------- | ---------------------------------- | ---------------------- |
| `in` (default) | Entry                              | `argsIn`               |
| `out`          | Return, for output buffers         | `argsOut`              |
| `inout`        | Both, to see how the value changed | `argsIn` and `argsOut` |

Swift has a keyword for this: a method can change the variable that it gets for an `inout` parameter, e.g. `func add(_ item: String, to list: inout [String])`. Such a parameter has `direction: inout` by default, as frooky sees it in the symbol of the method.

**Native output buffer (`direction: out`):**

`read(int fd, void *buf, size_t count)` fills `buf`, and returns how many bytes it read. frooky [knows `read`](../hook-declaration.md#known-functions), so its name is enough in a hook file. Declare the buffer of another function like this:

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

Examples: [Java](../examples/android/java/02_parameters_and_return_values/02_output_parameters.yaml), [native](../examples/android/native/02_parameters_and_return_values/02_output_parameters.yaml), [Objective-C](../examples/ios/objc/02_parameters_and_return_values/02_output_parameters.yaml), [Swift](../examples/ios/swift/02_parameters_and_return_values/03_inout_parameters.yaml)

## `slice`: Decode Only the Part With the Data

Often only a part of a buffer or an array holds data, and another value of the call says which part. `slice` decodes only this part. It is written in the same way in every language:

```yaml
- ["byte[]", input, { slice: { offset: off, length: len } }] # `len` bytes from `off`
- [const void *, buf, { slice: { length: len } }] # the first `len` bytes
- [void *, buf, { direction: out, slice: { length: $ret } }] # as many bytes as the function returns
- ["byte[]", key, { slice: { length: 32 } }] # always the first 32 bytes
```

| Key      | Meaning                               | Default                                                                                                                     |
| -------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `length` | How many elements to decode           | All of an array. A [pointer](./native.md#pointers-and-arrays) doesn't know how many there are, so it often needs a `length` |
| `offset` | How many elements to skip before that | `0`                                                                                                                         |

Both count elements, e.g. the bytes of a `byte[]` or a `void *`, and the numbers of an `int[]` or an `int *`. Each of them is one of:

- **The name of another parameter** of the hook, which is an integer or, in C, a pointer to one.
- **`$ret`, the return value.** Only for a parameter with `direction: out`. A native hook also needs a `returns`, unless frooky [knows the function](../hook-declaration.md#known-functions).
- **A number** without quotes, e.g. `32`.

For example, [`EVP_EncryptUpdate`](https://docs.openssl.org/3.0/man3/EVP_EncryptInit/) of OpenSSL, another function that frooky knows, encrypts `inl` bytes of `in`, and writes to `*outl` how many bytes the result in `out` has:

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

- **A `slice` needs an array or a pointer,** in Swift a [pointer](./swift.md#pointers). A return value can't have one: for a returned buffer of a fixed length, see [Return Values](./native.md#return-values) in native hooks.
- **A negative `length`** of a text that the caller passes means "up to the end", as in many C functions.
- **[`nullTerminatedArray`](./named-decoders.md#nullterminatedarray-decode-an-array-that-ends-with-null)** finds the end itself, so it only takes an `offset`, e.g. to skip `argv[0]`.

What frooky does if a `slice` can't be used:

| The length or the offset                                                                                                                       | What happens                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Names no parameter or several ones, is `$ret` without `direction: out`, or is no name and no whole number                                      | frooky rejects the hook file         |
| Is a value of another type, e.g. a `double` or a `String`, or is for a value without parts, e.g. an `int` or a `List`                          | frooky skips the hook with a warning |
| Is only known after the call, e.g. an `int *` with `direction: out`, but the buffer is decoded on entry: the buffer needs `direction: out` too | frooky skips the hook with a warning |
| Is negative in a call, e.g. the `-1` of a failed `read`, or behind a pointer that is `NULL`                                                    | The value is `null`                  |

Examples: [Java](../examples/android/java/04_decoder_settings/04_slice.yaml), [native](../examples/android/native/03_decoders/01_strings_and_buffers.yaml), [Swift](../examples/ios/swift/04_decoder_settings/06_slice.yaml)

## `maxItems`, `maxLength` and `maxDepth`: Limit Large and Nested Values

Hooks run inside the app on every call, so frooky limits how much of a value it decodes:

| Setting     | Highest value | Limits                                                                                                                                                      | Marker for what is left out                                              |
| ----------- | ------------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `maxItems`  |         20000 | The elements of one array or list, or the entries of one map                                                                                                | `"[truncated at N]"` as the last element, in a map under the key `"..."` |
| `maxLength` |      67108864 | The characters of a text or the bytes of a buffer, also of each one inside another value. In C, the bytes of a `char *` and the code units of a UTF-16 text | `...` at the end                                                         |
| `maxDepth`  |            50 | How deep [nested values](./README.md#nested-values) are decoded. The value itself is at depth 1, and each array, list, map, object or struct in it adds 1   | `"[max depth reached]"`                                                  |

```yaml
javaClass: android.content.Intent
hooks:
  - method: putExtras
    params:
      - [android.os.Bundle, extras, { maxItems: 20, maxDepth: 2 }]
```

For example, `{ maxItems: 5, maxLength: 500 }` on a `List<String>` shows at most 5 elements with at most 500 characters each. The fields of objects also have [limits of their own](./java.md#objects-and-fields).

A hook file with a larger value than the highest one gets this one. Filters only see what the limits leave: an `argFilter` finds nothing after `maxLength`, see [Limits Come Before Filters](../event-filters.md#limits-come-before-filters).

In addition, frooky decodes at most 20,000 elements of one value in total, and replaces each further one by `"[max items per value reached]"`. Each array, list, map, object or struct in the value counts as `maxItems` elements, also if it has fewer. This keeps a list that contains itself from hanging or crashing the app.

Examples: Java [`maxItems` and `maxLength`](../examples/android/java/04_decoder_settings/01_max_items.yaml) and [`maxDepth`](../examples/android/java/04_decoder_settings/02_max_depth.yaml), native [`maxItems` and `maxLength`](../examples/android/native/04_decoder_settings/01_max_items.yaml), Objective-C [`maxItems` and `maxLength`](../examples/ios/objc/04_decoder_settings/01_max_items.yaml) and [`maxDepth`](../examples/ios/objc/04_decoder_settings/02_max_depth.yaml), Swift [`maxLength`](../examples/ios/swift/04_decoder_settings/01_max_items.yaml) and [`maxDepth`](../examples/ios/swift/04_decoder_settings/02_max_depth.yaml)

## `maxBytesRead`: Limit What `sha256` Reads

The checksum of [`sha256`](./named-decoders.md#sha256-decode-bytes-as-a-checksum) needs all bytes of a value, also those after `maxLength`. `maxBytesRead` is the number of bytes that such a value can have at most. Raise it for a larger one, e.g. a file that the app reads at once:

```yaml
javaClass: java.nio.file.Files
hooks:
  - method: readAllBytes
    returns: { decoder: sha256, maxBytesRead: 16777216 } # 16 MB
```

- **The app waits** while frooky reads and hashes the value: about 2 ms per MB on an iPhone, and 4 to 7 ms on an Android emulator. The copy also takes memory of the app.
- **A larger value** gets no checksum: frooky logs a warning, and the next [level](./README.md#how-frooky-chooses-a-decoder) decides. `maxBytesRead` itself can be at most 268435456 (256 MB).

## `byteFormat`: Choose How Byte Buffers Are Decoded

`byteFormat` decides how byte buffers are shown:

| Hook            | Byte buffers                                                                                                                                                                                                                           |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Java            | `byte[]` and `ByteBuffer`                                                                                                                                                                                                              |
| Native          | A `jbyteArray` (Android), a `CFDataRef` (iOS), and an array of bytes such as `uint8_t[16]`. With the `length` of a `slice` also `void *`, `unsigned char *`, `uint8_t *`, `int8_t *`, and a pointer to an unknown type such as `SSL *` |
| Objective-C     | `NSData`, and the buffers of C as in native hooks                                                                                                                                                                                      |
| Swift (preview) | `Foundation.Data`, `NSData` and `[UInt8]`. With the `length` of a `slice` also `UnsafeRawPointer`, `UnsafePointer<UInt8>` and `UnsafePointer<Int8>`                                                                                    |

`byteFormat` has three values:

| `byteFormat`     | Shows                                                                                                    | Empty buffer |
| ---------------- | -------------------------------------------------------------------------------------------------------- | ------------ |
| `auto` (default) | UTF-8 text if every character is printable (including tabs and line breaks), else hex, e.g. `"0x00ff41"` | `""`         |
| `hex`            | Always hex                                                                                               | `"0x"`       |
| `string`         | Always text, as [`decoder: string`](./named-decoders.md#string-decode-bytes-as-text) shows a `byte[]`    | `""`         |

- **It also applies to buffers inside a value,** e.g. in a `Bundle`, a `Map` or an `NSDictionary`. A `decoder` such as `hex` or `string` wins over it.
- **Keys, IVs and salts can look like text.** In an object that frooky knows, e.g. a `java.security.Key`, they are always hex, unless `types` or a setting of the value itself changes that. Of a `byte[]` that is a parameter or a return value itself, e.g. of `getEncoded()`, frooky can't know it: set `byteFormat: hex` or `decoder: hex`.

```yaml
settings:
  byteFormat: hex

hookCollections:
  - swiftType: Foundation.JSONEncoder
    hooks:
      - encode(_:)
```

Examples: [Java](../examples/android/java/04_decoder_settings/05_byte_format.yaml), [native](../examples/android/native/04_decoder_settings/03_byte_format.yaml), [Objective-C](../examples/ios/objc/04_decoder_settings/04_byte_format.yaml), [Swift](../examples/ios/swift/04_decoder_settings/04_byte_format.yaml)

## `objectId`: Follow an Object

`objectId: true` adds the id of an object next to its value, whatever its decoder shows. It is the same text as the [`objectId`](../output.md#objectid) of the events about this object: in Java its identity hash code, in Objective-C and Swift its address. Compare the two to find every event of an object, e.g. where a key was created and which cipher uses it:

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
```

```json
{
  "javaClass": "javax.crypto.Cipher",
  "method": "init",
  "objectId": "8dd038b",
  "argsIn": [
    {
      "type": "java.security.Key",
      "name": "key",
      "value": {
        "type": "javax.crypto.spec.SecretKeySpec",
        "value": {
          "algorithm": "AES",
          "encoded": "0x000102030405060708090a0b0c0d0e0f",
          "format": "RAW"
        }
      },
      "objectId": "75da55a"
    }
  ]
}
```

| Hook            | Has an `objectId`                                                                                                                       |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Java            | An object, or an array of a primitive type                                                                                              |
| Native          | Android: a reference of JNI, e.g. `jobject`, `jclass` or `jstring`. iOS: an `id`, or a value of Core Foundation, e.g. `CFDictionaryRef` |
| Objective-C     | An object                                                                                                                               |
| Swift (preview) | An instance of a class, also of an Objective-C class                                                                                    |

- **In the settings of the file, a hook collection or a hook,** it applies to every parameter and return value that is an object. It is off by default, as asking Java for an id takes time.
- **It is about the value itself,** not about the objects in it. A field, a method in `call` or a type in `types` can have the setting too, e.g. `types: { java.security.PrivateKey: { objectId: true } }`.
- **Values without an identity** have none, e.g. a number, a text, a `String[]`, or a struct or an enum of Swift. A native pointer such as `SSL *` doesn't need one, as its `value` is an address and enough to compare.
- **Some Java objects have one without the setting,** as the event only shows their class: those [without data of their own](./java.md#objects-and-fields), e.g. a `WebView`, and the return value of a method that returns the object it was called on, e.g. of a builder. `returns: { decoder: fields }` shows this object.

[Output Format](../output.md#objectid) says how long an `objectId` identifies an object.

Examples: [Java](../examples/android/java/03_decoders/06_object_id.yaml), [native](../examples/android/native/03_decoders/07_object_id.yaml), [Objective-C](../examples/ios/objc/03_decoders/04_object_id.yaml), [Swift](../examples/ios/swift/03_decoders/05_object_id.yaml)

## `errno`: Add the Error Code of a Failed Call

Many C functions return `-1` or `NULL` on an error and set `errno` to the reason. `errno: true` on the return value of a native hook adds it:

```yaml
module: libc.so
hooks:
  - symbol: scandir
    params:
      - [const char *, dirp]
    returns: [int, { errno: true }]
```

An app that looks for other installed apps in `/data/app` isn't allowed to read this folder:

```json
{
  "returnValue": {
    "type": "int",
    "value": -1,
    "errno": {
      "number": 13,
      "name": "EACCES",
      "message": "Permission denied"
    }
  }
}
```

- **Only a failed call has it,** i.e. one that returned `-1`, `NULL` or `MAP_FAILED`. [Known functions](../hook-declaration.md#known-functions) of libc have it without a declaration.
- **It can be combined with a `decoder`,** as it doesn't change how the value itself is decoded: `returns: [int, { decoder: fd, errno: true }]`.
- **Some functions return the error number,** e.g. `pthread_create`, and don't set `errno`. Name the numbers with a map, on Android e.g. `{ decoder: { constant: { OK: 0, EAGAIN: 11, EINVAL: 22 } } }`. On iOS, `EAGAIN` is 35.

This lists the failed calls:

```bash
jq -c 'select(.returnValue.errno)' output.ndjson
```

See [`05_errno.yaml`](../examples/android/native/03_decoders/05_errno.yaml).
