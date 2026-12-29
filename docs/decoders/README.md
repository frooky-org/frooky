# Decoders

How frooky decodes the values in a call, and how you can change that. This page is the guide. To look something up, see the [named decoders](./named-decoders.md), the [decoder settings](./settings.md) and the pages of the [languages](#differences-between-languages).

> [!TIP]
> [Best Practices](../best-practices.md#make-the-events-readable) says when to use a decoder, and how to keep the events readable.

<!-- TOC -->

- [What Is a Decoder?](#what-is-a-decoder)
- [How frooky Chooses a Decoder](#how-frooky-chooses-a-decoder)
- [Choose a Decoder Yourself](#choose-a-decoder-yourself)
  - [`decoder`: Override the Default Decoder](#decoder-override-the-default-decoder)
  - [`types`: Decode All Values of a Type](#types-decode-all-values-of-a-type)
- [Nested Values](#nested-values)
- [Decoder Settings](#decoder-settings)
- [Differences Between Languages](#differences-between-languages)

<!-- /TOC -->

## What Is a Decoder?

Decoders turn the arguments and return values of a hooked call into structured output. frooky picks one for each value, so most hooks need no decoder settings.

For example, an app passes the bytes of a text to a method. Without a setting, the event shows them as `"Hello frooky"`. With `decoder: hex`, it shows `"0x48656c6c6f2066726f6f6b79"`.

**Decoding shouldn't change the app.** On its own, frooky runs no code of the app except what gives the text of an object, e.g. `toString()`. If that does more in your app, choose `decoder: fields`. Only [`call`](./named-decoders.md#call-call-methods-of-an-object) and [`elements`](./named-decoders.md#elements-decode-each-element) in your hook file can run other code of the app, so use them with care.

## How frooky Chooses a Decoder

frooky decodes a value by its type, unless you choose a decoder for this one value. It goes through four levels from top to bottom, and the first one with a decoder that fits decides. This is the same in every language, for every parameter, every return value and every [nested value](#nested-values):

| Level | Who decides                                                                                             | For which values                                                                                                                    | Example                                                                                                                                                                                                                                                                   |
| :---: | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|   1   | You, for one value: [`decoder`](#decoder-override-the-default-decoder) at the parameter or return value | This single value                                                                                                                   | `["byte[]", key, { decoder: hex }]`                                                                                                                                                                                                                                       |
|   2   | You, for a type: [`types`](#types-decode-all-values-of-a-type) at the top of the hook file              | Every value of the type in this hook file, also nested ones                                                                         | `com.example.Session: { decoder: { fields: [token] } }`                                                                                                                                                                                                                   |
|   3   | frooky, for its **known types** ([registries](../under-the-hood/decoders.md#registries))                | Every value of a type or of a function that frooky knows                                                                            | `Intent` by its action, data and extras, `NSString` by its text, `struct sockaddr *` by its address and port                                                                                                                                                              |
|   4   | frooky, for all other types: the **rules** of the [language](#differences-between-languages)            | Every other value, by its type at runtime. In C, by its declared type. **Also the fallback** if no decoder of the levels above fits | A primitive by its [value](../output.md#numbers-and-null), an array by its elements, an object by its text or its fields. If nothing else works, an address, or the class of an object with its [`objectId`](../output.md#objectid), e.g. `com.example.LoginView@75da55a` |

```mermaid
flowchart LR
    V([a value]) --> L1
    L1["<b>1.</b> decoder<br/>at the value"]
    L2["<b>2.</b> types<br/>in the hook file"]
    L3["<b>3.</b> known<br/>types"]
    L4["<b>4.</b> rules of<br/>the language"]
    L1 -- "none, or it<br/>doesn't fit" --> L2
    L2 -- "none, or it<br/>doesn't fit" --> L3
    L3 -- "none, or it<br/>doesn't fit" --> L4

    classDef user stroke:#1a9c9c,stroke-width:3px
    class L1,L2 user
```

**You control levels 1 and 2 (thick border), and they always win,** also where frooky knows more.

Use `-v` to see why frooky chose a decoder, e.g. `Decoder for java.util.TreeMap: elements (known by frooky: java.util.Map)`.

Example: [`PendingIntent.getActivity()`](<https://developer.android.com/reference/android/app/PendingIntent#getActivity(android.content.Context,%20int,%20android.content.Intent,%20int)>) has four parameters, and a different level decides about each of them:

```yaml
types:
  android.content.Intent:
    decoder:
      fields:
        - [mAction, action]
        - [mPackage, package]

hookCollections:
  - javaClass: android.app.PendingIntent
    hooks:
      - method: getActivity
        params:
          - [android.content.Context, context] # level 3: a known type
          - [int, requestCode] # level 4: a rule
          - [android.content.Intent, intent] # level 2: the entry in `types`
          - [int, flags, { decoder: { bitmask: { FLAG_IMMUTABLE: 0x4000000, FLAG_UPDATE_CURRENT: 0x8000000 } } }] # level 1: the `decoder` of this value
```

```json
{
  "argsIn": [
    {
      "type": "android.content.Context",
      "name": "context",
      "value": {
        "type": "android.app.Application",
        "value": {
          "flags": ["CONTEXT_CREDENTIAL_PROTECTED_STORAGE"],
          "packageName": "value_passing_java.frooky.target.app",
          "userId": 0
        }
      }
    },
    {
      "type": "int",
      "name": "requestCode",
      "value": 42
    },
    {
      "type": "android.content.Intent",
      "name": "intent",
      "value": {
        "action": "android.intent.action.VIEW",
        "package": "com.android.settings"
      }
    },
    {
      "type": "int",
      "name": "flags",
      "value": ["FLAG_IMMUTABLE", "FLAG_UPDATE_CURRENT"]
    }
  ]
}
```

Here, [`fields`](./named-decoders.md#fields-choose-the-fields-to-decode) shows the field `mAction` under the name `action`, and [`bitmask`](./named-decoders.md#constant-and-bitmask-decode-named-constants) shows the flags by the names in its map.

- **Level 1 counts for one value only:** `requestCode` and `flags` are both an `int`, but only `flags` has a `decoder`.
- **Level 2 wins over level 3:** frooky knows an `Intent` too. Without the entry in `types`, the event would have more of it, e.g. its extras.

See [`04_decoder_resolution.yaml`](../examples/android/java/03_decoders/04_decoder_resolution.yaml).

The next chapters explain the two levels that you control: [`decoder`](#decoder-override-the-default-decoder) for one value (level 1), and [`types`](#types-decode-all-values-of-a-type) for all values of a type (level 2).

## Choose a Decoder Yourself

### `decoder`: Override the Default Decoder

`decoder` selects a named decoder, e.g. `hex`, `string`, `fields` or `bitmask`. **[Named Decoders](./named-decoders.md#overview)** lists all of them, and what each one does.

For example:

```yaml
- ["byte[]", key, { decoder: hex }]                                       # a decoder
- ["byte[]", iv, { decoder: hex, maxLength: 20 }]                         # a decoder and another setting
- [int, mode, { decoder: { constant: { ENCRYPT: 1, DECRYPT: 2 } } }]      # a decoder with its options
- [com.example.Session, session, { decoder: { fields: [token, user] } }]
```

**Options** are inside `decoder` and belong to this one decoder, e.g. the names of the constants. **[Settings](#decoder-settings)** such as `maxLength` are next to `decoder`.

**On a return value,** it looks the same: `returns: { decoder: base64 }`. A native hook also needs the type: `returns: [char *, { decoder: base64 }]`, see [Parameters and Return Values](../hook-declaration.md#parameters-and-return-values).

`decoder` wins over the decoder frooky would pick and over [`byteFormat`](./settings.md#byteformat-choose-how-byte-buffers-are-decoded). If it doesn't fit the value or fails, frooky logs a warning and [picks the next one](#how-frooky-chooses-a-decoder), e.g. `decoder: base64` on a `String` that isn't base64 gives the string.

A hook only accepts the decoders of its kind. frooky rejects a hook file with another one, e.g. `decoder: fd` in a Java hook, and lists the valid names. An entry of `types` can have any of them, as it applies to all kinds of hooks. A hook without this decoder ignores it with a warning.

### `types`: Decode All Values of a Type

`types` at the top of a hook file says how the values of a type are decoded, also nested ones, in every hook of the file:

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

| Type                         | Written as                                                                                                 | Value                                                                                                                                        |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| A Java class or interface    | `com.example.Session`, or `Session` for this name in any package. A nested one is `com.example.Api.Client` | Its settings                                                                                                                                 |
| A Java array or a basic type | `"byte[]"`, `int`, `java.lang.String`                                                                      | Its settings                                                                                                                                 |
| A name of a C type           | `GLfloat`, `enum log_level`                                                                                | The type that it stands for, or `[type, { settings }]`. If frooky knows the name, e.g. `mode_t`, the settings are enough                     |
| A C struct                   | `struct point`, or the name of its `typedef`, e.g. `message_t`                                             | Its [fields](./native.md#structs), or its declaration in C. If [frooky knows](./native.md#known-structs) the struct, the settings are enough |
| An Objective-C class         | `NSData`, without a `*`                                                                                    | Its settings                                                                                                                                 |
| A Swift type                 | `Foundation.Data` or `Data`, `"[UInt8]"`, or `Array` for every array                                       | Its settings                                                                                                                                 |

- **Settings:** `decoder`, `maxLength`, `maxItems`, `maxDepth`, `maxBytesRead`, `byteFormat` and `objectId`. In C, the form `[type, { settings }]` also takes a `slice` with numbers.
- **Precedence:** they win over the settings of the file, the collection and the hook, and over what frooky knows about the type. Those of a parameter or a return value win over them.
- **Subclasses:** an entry also applies to the classes that extend or implement the type. If several entries fit, the closest one wins.
- **The keys of a map** don't change, see [Nested Values](#nested-values).

Examples: [Java](../examples/android/java/03_decoders/07_types.yaml), [native](../examples/android/native/03_decoders/11_types_with_settings.yaml), [Objective-C](../examples/ios/objc/03_decoders/05_types.yaml), [Swift](../examples/ios/swift/03_decoders/06_types.yaml)

## Nested Values

Many values have other values inside. The values of a map, the elements of a list, the fields of an object or a struct, and what a pointer points to are nested values. For example, this map contains another map, which contains a list:

```text
session               depth 1: a map
├─ id: 7
└─ user               depth 2: a map
   ├─ name: "alice"
   └─ roles           depth 3: a list
      ├─ "admin"
      └─ "dev"
```

**Each nested value gets a decoder of its own.** It goes through the four levels again, like a value that isn't nested.

**[`maxDepth`](./settings.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values) decides how deep frooky goes.** Each map, list, array, object or struct inside another one adds 1 to the depth. With `maxDepth: 2`, frooky still decodes `user`, but no longer the list in it:

```yaml
javaClass: org.json.JSONObject
hooks:
  - method: $init
    params:
      - [java.util.Map, session, { maxDepth: 2 }]
```

```json
{
  "type": "java.util.Map",
  "name": "session",
  "value": {
    "type": "java.util.LinkedHashMap",
    "value": {
      "id": { "type": "java.lang.Integer", "value": 7 },
      "user": {
        "type": "java.util.LinkedHashMap",
        "value": {
          "name": { "type": "java.lang.String", "value": "alice" },
          "roles": { "type": "java.util.ArrayList", "value": "[max depth reached]" }
        }
      }
    }
  }
}
```

Numbers, texts and buffers have nothing inside, so they don't add to the depth.

- **A decoder that only fits the elements is used for them,** at any of the four levels. `decoder: hex` on a `List<byte[]>`, an `NSArray` or a `char **` decodes each element as hex.
- **The keys of a map are names.** Nothing in the hook file changes them, not even `maxLength`. Settings only apply to the values, e.g. `decoder: hex` decodes an `NSDictionary` as `{ "user": { "type": "NSString", "value": "0x61646d696e" } }`.
- **A field can have a decoder of its own,** e.g. in [`decoder: { fields: [[key, { decoder: hex }]] }`](./named-decoders.md#fields-choose-the-fields-to-decode) or in the `fields` of a [struct](./native.md#structs). It is level 1 for this field, or level 3 for a field of a struct or a class that frooky knows.

## Decoder Settings

| You want to                                                                                         | Use                                                                                                                | Set on                           |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------- |
| Read a buffer that the method or function fills                                                     | [`direction: out`](./settings.md#direction-declare-the-time-of-decoding)                                           | Parameter                        |
| Read only the part of a buffer that holds the data                                                  | [`slice`](./settings.md#slice-decode-only-the-part-with-the-data)                                                  | Parameter, `types` for C         |
| Show the names of constants or flags, some fields of an object, or bytes as text, hex or a checksum | [`decoder`](#decoder-override-the-default-decoder)                                                                 | Parameter, return value, `types` |
| Decode all values of a type, e.g. of your own class or C struct                                     | [`types`](#types-decode-all-values-of-a-type)                                                                      | Top of the hook file             |
| Show more or less of large values                                                                   | [`maxItems`, `maxLength`, `maxDepth`](./settings.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values) | Everywhere                       |
| Get the checksum (`sha256`) of a very large value                                                   | [`maxBytesRead`](./settings.md#maxbytesread-limit-what-sha256-reads)                                               | Everywhere                       |
| Show buffers as text or as hex                                                                      | [`byteFormat`](./settings.md#byteformat-choose-how-byte-buffers-are-decoded)                                       | Everywhere                       |
| See which events are about the same object                                                          | [`objectId`](./settings.md#objectid-follow-an-object)                                                              | Everywhere                       |
| Only record calls with certain values                                                               | [`argFilter`](../event-filters.md#argument-filters)                                                                | Parameter                        |
| Only record calls with certain results                                                              | [`returnFilter`](../event-filters.md#return-filters)                                                               | Return value                     |
| Know why a native call failed                                                                       | [`errno`](./settings.md#errno-add-the-error-code-of-a-failed-call)                                                 | Native return value              |

This hook file uses most of them:

```yaml
settings:
  byteFormat: hex # every buffer as hex ...

hookCollections:
  - javaClass: javax.crypto.Cipher
    hooks:
      - method: doFinal
        params:
          - ["byte[]", input, { decoder: string }] # ... but this one as text

      - method: doFinal
        params:
          - ["byte[]", input, { slice: { offset: inputOffset, length: inputLen } }] # only the part with the data
          - [int, inputOffset]
          - [int, inputLen, { argFilter: { min: 16 } }] # only calls with at least 16 bytes
          - ["byte[]", output, { direction: inout }] # before and after the call

  - javaClass: javax.net.ssl.SSLParameters
    hooks:
      - method: setCipherSuites
        params:
          - ["java.lang.String[]", cipherSuites, { maxItems: 2 }] # only the first two

  - module: libc.so
    hooks:
      - symbol: inotify_add_watch
        params:
          - [int, fd]
          - [const char *, pathname]
          - [uint32_t, mask]
        returns: [int, { errno: true }] # with the reason if it fails
```

[All Settings](../hook-files.md#all-settings) lists the defaults and where each setting is allowed, and [Settings Precedence](../hook-files.md#settings-precedence) says which one wins.

## Differences Between Languages

What frooky shows without a setting, the types that it knows, and what else is special about the values of each language:

| Page                                             | Values                                                       |
| ------------------------------------------------ | ------------------------------------------------------------ |
| [Decoders for Java Hooks](./java.md)             | Objects of Java, Kotlin and Android, and own classes         |
| [Decoders for Native Hooks](./native.md)         | C types, pointers, arrays and structs, socket addresses      |
| [Decoders for Objective-C Hooks](./objc.md)      | Objects of Foundation and own classes, certificates, structs |
| [Decoders for Swift Hooks (Preview)](./swift.md) | Values of Swift, instances of classes, own types             |
