# Hook Files

A hook file is a YAML file that declares which methods and functions frooky hooks and how it decodes their values. This page covers the file as a whole. [Hook Declaration](./hook-declaration.md) describes how to declare the hooks in it.

> [!TIP]
> [Best Practices](./best-practices.md) has the rules for a readable, fast and stable hook file.

<!-- TOC -->

- [File Structure](#file-structure)
- [`metadata`](#metadata)
- [`types`](#types)
- [`hookCollections`](#hookcollections)
- [`settings`](#settings)
  - [All Settings](#all-settings)
  - [Settings Precedence](#settings-precedence)
- [Validation and Autocompletion](#validation-and-autocompletion)

<!-- /TOC -->

## File Structure

```yaml
schemaVersion: 1                  # Optional. Version of the hook-file format, currently 1

metadata:                         # Optional. Describes the file, changes nothing about the hooks
  id: crypto-keystore-and-cipher
  name: Keystore and Cipher
  platform: Android               # Android or iOS

settings:                         # Optional. Defaults for every hook in the file
  javaStackTrace: true

types:                            # Optional. How all values of a type are decoded, for every kind of hook
  com.example.Session: { decoder: { fields: [token, user] } }

hookCollections:                  # Required. What to hook
  - javaClass: javax.crypto.Cipher
    hooks:
      - doFinal
```

Most examples in these docs are a single hook collection. To run one, make it an entry of `hookCollections`: indent it, and write `-` and a space before its first key.

| Key               | Description                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `schemaVersion`   | Version of the hook-file format. Only `1` exists, which is the default.                                                  |
| `metadata`        | Describes the file, e.g. with an `id`, `tags` and a `severity`, see [`metadata`](#metadata).                             |
| `settings`        | Defaults for all hooks of the file, see [`settings`](#settings).                                                         |
| `types`           | How all values of a type are decoded in the file, see [`types`](#types).                                                 |
| `hookCollections` | A list of hook collections, each with the hooks of one class, type or module, see [`hookCollections`](#hookcollections). |

**A hook file is for one platform.** Native hooks can be in one file with Java hooks, or with Objective-C and Swift hooks. frooky rejects a file that has hooks of both platforms, or hooks that don't fit the `platform` of its [`metadata`](#metadata).

## `metadata`

`metadata` describes a hook file for its readers and for tools. frooky passes it on to the [output](./output.md#hook-file) and doesn't act on it, except for `id` and `platform`. Every field is optional:

| Field         | Value                                         | Description                                                                                                                                                                            |
| ------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`          | Text of letters, digits, `.`, `_` and `-`     | Names the hook file in the output, see below                                                                                                                                           |
| `name`        | Text                                          | A title                                                                                                                                                                                |
| `description` | Text                                          | What the hooks record                                                                                                                                                                  |
| `platform`    | `Android` or `iOS`                            | The hooks have to fit it, and frooky warns if the device has another one                                                                                                               |
| `tags`        | List of texts                                 | Free labels, e.g. `MASVS-CRYPTO-1` or `CWE-327`                                                                                                                                        |
| `version`     | Whole number                                  | The version of the hook file                                                                                                                                                           |
| `author`      | Text                                          | Who wrote it                                                                                                                                                                           |
| `severity`    | `info`, `low`, `medium`, `high` or `critical` | The author's rating of what the hooks record, for a tool that reads the events                                                                                                         |
| `references`  | List of texts                                 | Links or other sources about what the file records, e.g. a test case. The documentation of a hooked API goes into a [`# Docs:` comment](./best-practices.md#write-readable-hook-files) |
| `custom`      | A map with any content                        | Your own fields, e.g. `cwe: 327`. Any other key in `metadata` is rejected                                                                                                              |

```yaml
metadata:
  id: crypto-ecb-mode
  name: Block Cipher in ECB Mode
  platform: Android
  tags: [MASVS-CRYPTO-1, CWE-327]
  severity: high
  references:
    - https://cwe.mitre.org/data/definitions/327.html
  custom:
    owner: team-crypto
```

- **Every event names its hook files** in [`hookFiles`](./output.md#hookfiles), by their `id`. A hook file without one is named by its path as given on the command line, which changes when the file moves.
- **An `id` is unique in a run:** frooky rejects two hook files with the same one.
- **Describe what doesn't depend on the app,** e.g. the weakness (CWE) that the hooks look for. What a call means in one app is decided by whoever reads the events, see [Non-Goals](./design-goals.md#non-goals).

## `types`

`types` says how all values of a type are decoded, in every hook of the file:

```yaml
types:
  com.example.Session: { decoder: { fields: [token, user] } }   # show these two fields of a class
  GLfloat: float                                                # what a type name in C stands for
```

A type is a class, an interface, an array or a basic type of Java, a class of Objective-C, a type of Swift or C, or a C struct. [`types`: Decode All Values of a Type](./decoders/README.md#types-decode-all-values-of-a-type) describes how each one is written.

## `hookCollections`

A hook collection names a class, a type or a module, and the `hooks` in it. Its `settings` are the defaults for these hooks:

```yaml
hookCollections:
  - javaClass: javax.crypto.Cipher
    settings:
      javaStackTrace: true
    hooks:
      - init
      - doFinal

  - module: libssl.so
    hooks:
      - SSL_write
```

The first key tells the kind of the hooks. [Hook Declaration](./hook-declaration.md) describes how to declare them, with their parameters and return values:

| Key         | Hooks                        | Platform     | Collection options                                                                                                   | Reference                                                    |
| ----------- | ---------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `javaClass` | Java and Kotlin methods      | Android      | [`includeSubclasses`](./hook-declaration.md#includesubclasses), [`classLoader`](./hook-declaration.md#class-loaders) | [Java Hooks](./hook-declaration.md#java-hooks)               |
| `module`    | Native functions (C and C++) | Android, iOS | -                                                                                                                    | [Native Hooks](./hook-declaration.md#native-hooks)           |
| `objcClass` | Objective-C methods          | iOS          | [`includeSubclasses`](./hook-declaration.md#includesubclasses)                                                       | [Objective-C Hooks](./hook-declaration.md#objective-c-hooks) |
| `swiftType` | Swift methods (preview)      | iOS          | -                                                                                                                    | [Swift Hooks](./hook-declaration.md#swift-hooks-preview)     |

Several hooks can hook the same method or function, see [Multiple Hooks on the Same Method or Function](./multiple-hooks.md).

## `settings`

Settings say which calls frooky records, how much of a value it shows, and how it decodes it. All of them are optional.

### All Settings

The last four columns say where you can write a setting:

| Setting                                                                                             |  Default  | What it does                                                                         | File, collection, hook | `types` | Parameter | Return value |
| --------------------------------------------------------------------------------------------------- | :-------: | ------------------------------------------------------------------------------------ | :--------------------: | :-----: | :-------: | :----------: |
| **What to record**                                                                                  |           |                                                                                      |                        |         |           |              |
| [`callerFilter`](./event-filters.md#filter-by-caller)                                               |     -     | Only record the calls of matching callers                                            |           ✅           |   ❌    |    ❌     |      ❌      |
| [`argFilter`](./event-filters.md#argument-filters)                                                  |     -     | Only record the calls whose argument matches                                         |           ❌           |   ❌    |    ✅     |      ❌      |
| [`returnFilter`](./event-filters.md#return-filters)                                                 |     -     | Only record the calls whose return value matches                                     |           ❌           |   ❌    |    ❌     |      ✅      |
| [`javaStackTrace`](./stack-traces.md) ¹                                                             |  `false`  | Record the Java stack of the call                                                    |           ✅           |   ❌    |    ❌     |      ❌      |
| [`nativeStackTrace`](./stack-traces.md) ²                                                           |  `false`  | Record the native stack of the call                                                  |           ✅           |   ❌    |    ❌     |      ❌      |
| [`maxStackFrames`](./stack-traces.md)                                                               |    `5`    | Frames to record per stack, at least `0`                                             |           ✅           |   ❌    |    ❌     |      ❌      |
| [`installEarly`](./hook-installation-timing.md#installearly-hook-before-targetready) ³              |  `false`  | Android: install the hook without waiting for `targetReady`                          |           ✅           |   ❌    |    ❌     |      ❌      |
| **How much to show**                                                                                |           |                                                                                      |                        |         |           |              |
| [`maxLength`](./decoders/settings.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values) |  `1000`   | Characters of a text, or bytes of a buffer, at least `1`                             |           ✅           |   ✅    |    ✅     |      ✅      |
| [`maxItems`](./decoders/settings.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values)  |   `100`   | Elements of a list or map, at least `1`                                              |           ✅           |   ✅    |    ✅     |      ✅      |
| [`maxDepth`](./decoders/settings.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values)  |   `10`    | Levels of nested values, at least `1`                                                |           ✅           |   ✅    |    ✅     |      ✅      |
| [`maxBytesRead`](./decoders/settings.md#maxbytesread-limit-what-sha256-reads)                       | `1048576` | Bytes to read for a decoder that needs the whole value (e.g. `sha256`), at least `1` |           ✅           |   ✅    |    ✅     |      ✅      |
| **How to decode**                                                                                   |           |                                                                                      |                        |         |           |              |
| [`byteFormat`](./decoders/settings.md#byteformat-choose-how-byte-buffers-are-decoded)               | `"auto"`  | Show buffers as text or hex                                                          |           ✅           |   ✅    |    ✅     |      ✅      |
| [`objectId`](./decoders/settings.md#objectid-follow-an-object)                                      |  `false`  | Add the id of an object, as in the events about it                                   |           ✅           |   ✅    |    ✅     |      ✅      |
| [`decoder`](./decoders/README.md#decoder-override-the-default-decoder)                              |     -     | Use this decoder instead of the one frooky picks                                     |           ❌           |   ✅    |    ✅     |      ✅      |
| [`direction`](./decoders/settings.md#direction-declare-the-time-of-decoding)                        |   `in`    | Decode the argument on entry (`in`), on return (`out`) or both (`inout`)             |           ❌           |   ❌    |    ✅     |      ❌      |
| [`slice`](./decoders/settings.md#slice-decode-only-the-part-with-the-data) ⁶                        |     -     | Decode only the part of the argument that holds the data                             |           ❌           |  ✅ ⁴   |    ✅     |      ❌      |
| [`errno`](./decoders/settings.md#errno-add-the-error-code-of-a-failed-call) ⁵                       |  `false`  | Add the C error code of a failed call                                                |           ❌           |   ❌    |    ❌     |      ✅      |
| **What to change**                                                                                  |           |                                                                                      |                        |         |           |              |
| [`set`](./set-values.md) ⁶                                                                          |     -     | Give the app this value instead                                                      |           ❌           |   ❌    |    ✅     |      ✅      |

¹ Android only. ² Not for Java hooks. ³ Android native hooks only. ⁴ Only for C types, and only with numbers, not with the name of a parameter. ⁵ Native hooks only. ⁶ In Swift hooks, `slice` only works on [pointers](./decoders/swift.md#pointers), and `set` only on [some types](./set-values.md#swift).

- **frooky rejects a setting in a place where it can't work,** and says where it belongs. A hook collection or a hook also can't have a setting that its kind of hook doesn't know, e.g. `installEarly` in Java hooks.
- **The `settings` of the file** can have settings for all kinds of hooks. Each hook uses those that it knows.
- **Some mistakes only show at runtime,** as they depend on the type of the value. frooky then logs a warning: it skips a hook with a [`slice`](./decoders/settings.md#slice-decode-only-the-part-with-the-data) that can't be used, and ignores a `set` that it can't write.

### Settings Precedence

You can write the same setting in several places. From top to bottom, each place wins over the ones above it:

| Where                                                                                                                                                                                                                   | Applies to                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| The default of frooky, see [All Settings](#all-settings)                                                                                                                                                                | Everything                                                                         |
| `settings` at the top of the hook file                                                                                                                                                                                  | Every hook in the hook file                                                        |
| `settings` of a hook collection, next to `javaClass`, `module`, `objcClass` or `swiftType`                                                                                                                              | Every hook in the collection                                                       |
| `settings` of a hook, next to `method`, `symbol` or `offset`                                                                                                                                                            | This hook, with all methods or overloads that it matches                           |
| The type of the value: first what frooky knows about it, e.g. that the bytes of a `java.security.Key` are shown as hex, then its entry in [`types`](./decoders/README.md#types-decode-all-values-of-a-type), which wins | Every value of this type in the hook file, in all kinds of hooks, also nested ones |
| A parameter, `returns`, or a member in `fields` or `call`                                                                                                                                                               | This value                                                                         |

```yaml
settings:
  javaStackTrace: true
  maxStackFrames: 1
  maxLength: 10

hookCollections:
  - javaClass: android.net.Uri
    settings:
      maxStackFrames: 2
      maxLength: 15
    hooks:
      - method: decode
        settings:
          maxStackFrames: 3
          maxLength: 20
        params:
          - [java.lang.String, s, { maxLength: 25 }]
        returns: { maxLength: 30 }
```

An event of `decode` has up to 3 Java stack frames: `maxStackFrames` comes from the hook, `javaStackTrace` from the file. The argument has up to 25 characters, the return value up to 30.

- **Each setting is looked up on its own.** A parameter with only `{ maxLength: 20 }` keeps the decoder that `types`, a known type or a rule gives it, see [How frooky Chooses a Decoder](./decoders/README.md#how-frooky-chooses-a-decoder).
- **Nested values:** `maxLength`, `maxItems`, `maxDepth`, `maxBytesRead` and `byteFormat` of a value also apply to the values in it. An entry in `types` for the type of such a nested value is closer, so it wins. What a pointer of C points to isn't nested: the settings of a `struct point *` are those of the struct. All other settings of a value are only for the value itself, except a `decoder` that only fits the elements: it is used for them, see [Nested Values](./decoders/README.md#nested-values).
- **One hook file at a time:** `settings` and `types` don't change what another hook file records in the [same run](./cli.md#several-hook-files). Two hook files can decode the same type differently, see [Multiple Hooks on the Same Method or Function](./multiple-hooks.md).

Examples: [Java](./examples/android/java/06_settings_precedence/), [native](./examples/android/native/06_settings_precedence/), [Objective-C](./examples/ios/objc/06_settings_precedence/), [Swift](./examples/ios/swift/06_settings_precedence/)

## Validation and Autocompletion

frooky checks a hook file against its [JSON schema](./schema/frooky-config.schema.json) before it connects to the device. It rejects a file with an unknown key, e.g. a misspelled `callerFilters`, or an invalid value, and the message names the field. Fields of your own only go into [`metadata.custom`](#metadata).

It also rejects what can never work, although each value alone is allowed:

| Mistake                                                                   | Example                                                                                     |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| A filter that no value can match                                          | `{ min: 5, max: 1 }`                                                                        |
| A regular expression that JavaScript doesn't know                         | `{ matches: "(?i)token" }` or `{ matches: "*.db" }`                                         |
| A `set` that doesn't fit the type                                         | `[boolean, enabled, { set: "true" }]` or `{ hex: "abc" }`                                   |
| A setting for a return value that doesn't exist                           | `returns: [void, { returnFilter: { equals: 1 } }]`, or a filter for the constructor `$init` |
| Another number of `params` than the Objective-C method has                | One for `-setObject:forKey:`, which takes two, one for each colon                           |
| A `slice` without a needed `length`, or with a name that no parameter has | `[void *, data, { slice: { offset: 4 } }]`                                                  |

`--validate` only does these checks, without a device and an app:

```bash
frooky --validate hooks.yaml crypto.yaml
```

```text
Valid hook file hooks.yaml
Invalid hook file crypto.yaml: hookCollections[0].settings: Additional properties are not allowed ('callerFilters' was unexpected)
```

It exits with `1` if a file is invalid. A valid file can still name a class, method or symbol that the app doesn't have: frooky reports those as [`not found` or `waiting`](./cli.md#if-nothing-is-recorded) when it runs. The same is true for what only the agent knows, e.g. whether a C type exists or what a Java method returns: frooky then skips the hook or the setting with a warning.

Editors can use the schema for autocompletion, e.g. VS Code with the [YAML extension](https://marketplace.visualstudio.com/items?itemName=redhat.vscode-yaml) and this first line in the hook file:

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/frooky-org/frooky/main/docs/schema/frooky-config.schema.json
```
