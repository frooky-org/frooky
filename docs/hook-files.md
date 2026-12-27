# Hook Files

A hook file is a YAML file that declares which methods and functions frooky hooks and how it decodes their values. This page covers what all hook kinds share.

<!-- TOC -->

- [File Structure](#file-structure)
  - [Metadata](#metadata)
  - [YAML Rules](#yaml-rules)
- [Parameters](#parameters)
  - [Java Parameters](#java-parameters)
  - [Native Parameters](#native-parameters)
  - [Optional Arguments](#optional-arguments)
- [Return Values](#return-values)
- [`set`: Change a Value](#set-change-a-value)
- [Settings](#settings)
  - [All Settings](#all-settings)
  - [Settings Precedence](#settings-precedence)
- [Multiple Hooks on the Same Method or Function](#multiple-hooks-on-the-same-method-or-function)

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

| Key               | Description                                                                                                                                                                                   |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion`   | Version of the hook-file format. Only `1` exists, which is the default.                                                                                                                       |
| `metadata`        | Describes the file, e.g. with an `id`, `tags` and a `severity`, see [Metadata](#metadata).                                                                                                    |
| `settings`        | Defaults for all hooks of the file, see [Settings](#settings).                                                                                                                                |
| `types`           | How all values of a type are decoded in the file: a class of Java or Objective-C, a type of Swift or C, or a C struct, see [`types`](./decoders/README.md#types-decode-all-values-of-a-type). |
| `hookCollections` | A list of hook collections. Each one names a class, type or module, and the `hooks` in it. It can have its own `settings` for all its hooks.                                                  |

The key of a hook collection tells its kind:

| Key         | Hooks                        | Platform      | Collection options                 | Reference                                                  |
| ----------- | ---------------------------- | ------------- | ---------------------------------- | ---------------------------------------------------------- |
| `javaClass` | Java and Kotlin methods      | Android       | `includeSubclasses`, `classLoader` | [Java Hook Declaration](./java-hook-declaration.md)        |
| `module`    | Native functions (C and C++) | Android, iOS  | -                                  | [Native Hook Declaration](./native-hook-declaration.md)    |
| `objcClass` | Objective-C methods          | iOS           | `includeSubclasses`                | [Objective-C Hook Declaration](./objc-hook-declaration.md) |
| `swiftType` | Swift methods                | iOS (preview) | -                                  | [Swift Hook Declaration](./swift-hook-declaration.md)      |

**A hook file is for one platform.** Native hooks can be in one file with Java hooks, or with Objective-C and Swift hooks. frooky rejects a file that has hooks of both platforms, or hooks that don't fit the `platform` of its [`metadata`](#metadata).

Every hook has a short form and a long form. Start with the short form, and use the long one when you need more:

```yaml
hooks:
  - doFinal                               # short form
  - [doFinal, { byteFormat: string }]     # short form with settings
  - method: doFinal                       # long form. Native hooks: `symbol` or `offset`
    params:
      - ["byte[]", input]
    returns: { decoder: hex }
    settings:
      javaStackTrace: true
```

frooky checks a hook file against its [JSON schema](./schema/frooky-config.schema.json) before it connects to the device. An unknown key, e.g. a misspelled `callerFilters`, or an invalid value rejects the file with a message that names the field. Fields of your own only go into [`metadata.custom`](#metadata).

`--validate` only does this check, without a device and an app:

```bash
frooky --validate hooks.yaml crypto.yaml
```

```text
Valid hook file hooks.yaml
Invalid hook file crypto.yaml: hookCollections[0].settings: Additional properties are not allowed ('callerFilters' was unexpected)
```

It exits with `1` if a file is invalid. A valid file can still name a class, method or symbol that the app doesn't have: frooky reports those as [`not found` or `waiting`](./cli.md#if-nothing-is-recorded) when it runs.

Editors can use the schema for autocompletion, e.g. VS Code with the [YAML extension](https://marketplace.visualstudio.com/items?itemName=redhat.vscode-yaml) and this first line in the hook file:

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/frooky-org/frooky/main/docs/schema/frooky-config.schema.json
```

### Metadata

`metadata` describes a hook file for its readers and for tools. frooky passes it on to the [output](./output.md#hook-file) and doesn't act on it, except for `id` and `platform`. Every field is optional:

| Field         | Value                                         | Description                                                                                                   |
| ------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `id`          | Text of letters, digits, `.`, `_` and `-`     | Names the hook file in the output, see below                                                                  |
| `name`        | Text                                          | A title                                                                                                       |
| `description` | Text                                          | What the hooks record                                                                                         |
| `platform`    | `Android` or `iOS`                            | The hooks have to fit it, and frooky warns if the device has another one                                      |
| `tags`        | List of texts                                 | Free labels, e.g. `MASVS-CRYPTO-1` or `CWE-327`                                                               |
| `version`     | Whole number                                  | The version of the hook file                                                                                  |
| `author`      | Text                                          | Who wrote it                                                                                                  |
| `severity`    | `info`, `low`, `medium`, `high` or `critical` | The author's rating of what the hooks record, for a tool that reads the events                                |
| `references`  | List of texts                                 | Links or other sources about what the file records, e.g. a test case. `# Docs:` links the API of a collection |
| `custom`      | A map with any content                        | Your own fields, e.g. `cwe: 327`. Any other key in `metadata` is rejected                                     |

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

### YAML Rules

| Rule                                      | Example                             | Otherwise                                                  |
| ----------------------------------------- | ----------------------------------- | ---------------------------------------------------------- |
| Quote a value that starts with `*`        | `"*Final"`                          | YAML reads it as an alias                                  |
| Quote a type that contains `[]`           | `"byte[]"`, `"char *const []"`      | YAML reads it as a list                                    |
| A pointer type needs no quotes            | `const char *`                      | `*` is only syntax at the start of a value                 |
| Quote an Objective-C method               | `"-setObject:forKey:"`              | YAML reads `-` and `:` as syntax                           |
| Start every hook with its own `-`         | `- symbol: open`, `- symbol: close` | frooky reports the key that is set twice, with its line    |
| Put each parameter with a name in `[...]` | `params: [[int, fd]]`               | `[int, fd]` is two parameters, of the types `int` and `fd` |

## Parameters

`params` lists the parameters of a method or function, each with its type and optionally a name and settings:

```yaml
module: libc.so
hooks:
  - symbol: write
    params:
      - [int, fd, { decoder: fd }]   # type, name, settings
      - [const void *, buf]          # type, name
      - size_t                       # type only
```

| You declare      | Short form                   | Long form                                            |
| ---------------- | ---------------------------- | ---------------------------------------------------- |
| Only the type    | `int`                        | `{ type: int }`                                      |
| A name           | `[int, fd]`                  | `{ type: int, name: fd }`                            |
| Settings         | `[int, { decoder: fd }]`     | `{ type: int, settings: { decoder: fd } }`           |
| A name, settings | `[int, fd, { decoder: fd }]` | `{ type: int, name: fd, settings: { decoder: fd } }` |

- **Names** appear in the events next to the value, and [`slice`](./decoders/settings.md#slice-decode-only-the-part-with-the-data) refers to other parameters by them. A name has letters, digits, `_` and `$`, and doesn't start with a digit. `$ret` is reserved for the return value, and a name that a `slice` refers to must be unique within the hook.
- **Settings** apply to this parameter alone, e.g. `decoder`, `direction` or `argFilter`, see [All Settings](#all-settings).

What `params` does depends on the kind of hook:

| Hook            | Without `params`                                                             | With `params`                                                          |
| --------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Java            | Hooks every overload, types from reflection                                  | Hooks the overload with exactly these types                            |
| Native          | Decodes only [known functions](./native-hook-declaration.md#known-functions) | Decodes the declared parameters. The last ones can be left out         |
| Objective-C     | Types from the method's type encoding                                        | Names and settings. One per argument, without `self` and `_cmd`        |
| Swift (preview) | Hooks every overload, types from the symbol                                  | Hooks the overloads with these types. One per argument, without `self` |

### Java Parameters

Types are written as in Java, e.g. `byte[]`, `String` or `java.lang.String`, see [Java Types](./java-hook-declaration.md#java-types). This hooks one [constructor of `WebView`](https://developer.android.com/reference/kotlin/android/webkit/WebView#public-constructors):

```yaml
javaClass: android.webkit.WebView
hooks:
  # WebView(context: Context, attrs: AttributeSet?, defStyleAttr: Int, privateBrowsing: Boolean)
  - method: $init
    params:
      - [android.content.Context, context]
      - [android.util.AttributeSet, attrs]
      - [int, defStyleAttr]
      - [boolean, privateBrowsing]
```

### Native Parameters

Types are written as in C, see [The Declared Type Decides](./decoders/native.md#the-declared-type-decides). [`types`](./decoders/README.md#types-decode-all-values-of-a-type) declares type names that frooky doesn't know, e.g. `GLfloat`. This hooks [`sqlite3_exec`](https://sqlite.org/c3ref/exec.html):

```yaml
module: libsqlite.so
hooks:
  # int sqlite3_exec(sqlite3 *, const char *sql, int (*callback)(void *, int, char **, char **), void *, char **errmsg)
  - symbol: sqlite3_exec
    params:
      - sqlite3 *
      - [const char *, sql]
      - [void *, callback]
      - void *
      - [char **, errmsg]
    returns: int
```

### Optional Arguments

The optional arguments of a C function (`...`), e.g. the `mode` of [`open`](https://www.man7.org/linux/man-pages/man2/open.2.html), can be declared like other parameters. frooky can't know whether the caller passed them: if not, the value has no meaning. The other arguments tell, e.g. `mode` only counts if `flags` contains `O_CREAT` or `O_TMPFILE`.

> [!IMPORTANT]
> On iOS, leave optional arguments out. They are passed in another place than the other arguments, so frooky shows a wrong value even if the caller passed them.

## Return Values

`returns` declares how the return value is decoded. It appears in the event as [`returnValue`](./output.md#common-event-fields).

**Native hooks** declare the type, in the same forms as a parameter. Without `returns`, only [known functions](./native-hook-declaration.md#known-functions) have a `returnValue`:

| You declare      | Short form                            | Long form                                                     |
| ---------------- | ------------------------------------- | ------------------------------------------------------------- |
| Only the type    | `returns: int`                        | `returns: { type: int }`                                      |
| A name           | `returns: [int, fd]`                  | `returns: { type: int, name: fd }`                            |
| Settings         | `returns: [int, { errno: true }]`     | `returns: { type: int, settings: { errno: true } }`           |
| A name, settings | `returns: [int, fd, { errno: true }]` | `returns: { type: int, name: fd, settings: { errno: true } }` |

```yaml
module: libcrypto.so
hooks:
  - symbol: EVP_DigestFinal_ex
    params:
      - [EVP_MD_CTX *, ctx]
      - [unsigned char *, md, { direction: out, slice: { length: s } }]
      - [unsigned int *, s, { direction: out }]
    returns: int
```

**Java, Objective-C and Swift hooks** know the type from the app. `returns` only takes settings, and is optional:

```yaml
javaClass: android.util.Base64
hooks:
  - method: encodeToString
    returns: { decoder: base64 }      # long form: { settings: { decoder: base64 } }
```

Without `params`, `returns` applies to every overload.

## `set`: Change a Value

`set` in the settings of a parameter or of `returns` gives the app a fixed value instead of its own, e.g. `[int, arg, { set: 7 }]`. The call still runs, and the event has both values. [Set Values](./set-values.md) describes which value each type takes, which hooks can change one, and the risks.

## Settings

Settings say which calls frooky records, how much of a value it shows, and how it decodes it. All of them are optional.

### All Settings

The last four columns say where you can write a setting:

| Setting                                                                                             |  Default  | What it does                                                                         | File, collection, hook | `types` | Parameter | Return value |
| --------------------------------------------------------------------------------------------------- | :-------: | ------------------------------------------------------------------------------------ | :--------------------: | :-----: | :-------: | :----------: |
| **What to capture**                                                                                 |           |                                                                                      |                        |         |           |              |
| [`callerFilter`](./filters-and-stack-traces.md#caller-filters)                                      |     -     | Only record the calls of matching callers                                            |           ✅           |   ❌    |    ❌     |      ❌      |
| [`argFilter`](./filters-and-stack-traces.md#argument-filters)                                       |     -     | Only record the calls whose argument matches                                         |           ❌           |   ❌    |    ✅     |      ❌      |
| [`returnFilter`](./filters-and-stack-traces.md#return-filters)                                      |     -     | Only record the calls whose return value matches                                     |           ❌           |   ❌    |    ❌     |      ✅      |
| [`javaStackTrace`](./filters-and-stack-traces.md#stack-traces) ¹                                    |  `false`  | Record the Java stack of the call                                                    |           ✅           |   ❌    |    ❌     |      ❌      |
| [`nativeStackTrace`](./filters-and-stack-traces.md#stack-traces) ²                                  |  `false`  | Record the native stack of the call                                                  |           ✅           |   ❌    |    ❌     |      ❌      |
| [`maxStackFrames`](./filters-and-stack-traces.md#stack-traces)                                      |    `5`    | Frames to record per stack, at least `0`                                             |           ✅           |   ❌    |    ❌     |      ❌      |
| [`installEarly`](./startup-and-stability.md#installearly-true) ³                                    |  `false`  | Android: install the hook without waiting for `targetReady`                          |           ✅           |   ❌    |    ❌     |      ❌      |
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

¹ Android only. ² Not for Java hooks. ³ Android native hooks only. ⁴ C types only, with numbers. ⁵ Native hooks only. ⁶ In Swift hooks, `slice` only works on [pointers](./decoders/swift.md#pointers), and `set` only on [some types](./set-values.md#swift).

- **frooky rejects a setting in a place where it can't work,** and says where it belongs. A hook collection or a hook can also not have a setting that its kind of hook doesn't know, e.g. `installEarly` in Java hooks.
- **The `settings` of the file** can have settings for all kinds of hooks. Each hook uses those that it knows.
- **What depends on the type of a value** only shows at run time, each with a warning: frooky skips a hook with a `slice` on a value without parts, and ignores a `set` that it can't write.

### Settings Precedence

You can write the same setting in several places. From top to bottom, each place wins over the ones above it:

| Where                                                                                                                                                                   | Applies to                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| The default of frooky, see [All Settings](#all-settings)                                                                                                                | Everything                                                                         |
| `settings` at the top of the hook file                                                                                                                                  | Every hook in the hook file                                                        |
| `settings` of a hook collection, next to `javaClass`, `module`, `objcClass` or `swiftType`                                                                              | Every hook in the collection                                                       |
| `settings` of a hook, next to `method`, `symbol` or `offset`                                                                                                            | This hook, with all methods or overloads that it matches                           |
| The type of the value: what frooky knows about it, e.g. that keys are hex, and over that its entry in [`types`](./decoders/README.md#types-decode-all-values-of-a-type) | Every value of this type in the hook file, in all kinds of hooks, also nested ones |
| A parameter, `returns`, or a member in `fields` or `call`                                                                                                               | This value                                                                         |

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

- **Each setting is looked up on its own.** A parameter with only `{ maxLength: 20 }` keeps the decoder from `types`, from frooky or from a rule, see [How frooky Chooses a Decoder](./decoders/README.md#how-frooky-chooses-a-decoder).
- **Nested values:** `maxLength`, `maxItems`, `maxDepth`, `maxBytesRead` and `byteFormat` of a value also apply to the values in it. An entry in `types` for the type of such a nested value is closer, so it wins. All other settings of a value are only for the value itself. A `decoder` that only fits the elements is used for them, see [Nested Values](./decoders/README.md#nested-values).
- **One hook file at a time:** `settings` and `types` don't change what another hook file records in the [same run](./cli.md#several-hook-files). Two hook files can decode the same type differently, see [Multiple Hooks on the Same Method or Function](#multiple-hooks-on-the-same-method-or-function).

Examples: [Java](./examples/android/java/06_settings_precedence/), [native](./examples/android/native/06_settings_precedence/), [Objective-C](./examples/ios/objc/06_settings_precedence/), [Swift](./examples/ios/swift/06_settings_precedence/)

## Multiple Hooks on the Same Method or Function

Several hooks, also from different hook files, can hook the same method or function:

- The method or function still runs once per call, and every hook decodes and records the call once with its own `params`, `returns`, `settings` and file `types`.
- Hooks that record a call in exactly the same way share one event, which lists their hook files in [`hookFiles`](./output.md#hookfiles). A hook that shows the call differently has its own event.
- Each hook applies its own filters. If one drops the call, the others still record it, and the event doesn't list its hook file.
- Removing a hook, e.g. with [watch mode](./cli.md#watch-mode), stops only its events. The method or function is restored once its last hook is gone, with [exceptions on iPhones without a jailbreak](./ios.md#features-that-work-differently).
- An identical declaration in the same file is only hooked once.
- The events of one call have the same [`objectId`](./output.md#common-event-fields), except for static methods, which have none.
- Two native symbols can be the same function, e.g. `memcpy` and `memmove` in some libcs. Hooking both records each call twice, and frooky warns.

```yaml
hookCollections:
  - javaClass: javax.crypto.Cipher
    hooks:
      - init
      - method: init
        params:
          - [int, opmode, { decoder: { constant: { names: "*_MODE" } } }]
          - [java.security.Key, key]
```

A call of `init(int, Key)` produces two events, one with the raw `opmode` (`1`) and one with its name (`"ENCRYPT_MODE"`). Calls of other overloads produce one.

Two hook files in the same run can also hook the same method with different `types`, e.g. one to follow a key by its [`objectId`](./decoders/settings.md#objectid-follow-an-object) and one to inspect its properties:

```yaml
# follow-keys.yaml
metadata:
  id: follow-keys
types:
  java.security.PrivateKey: { decoder: string, objectId: true }
hookCollections:
  - javaClass: java.security.Signature
    hooks:
      - initSign
```

```yaml
# inspect-keys.yaml
metadata:
  id: inspect-keys
hookCollections:
  - javaClass: java.security.Signature
    hooks:
      - initSign
```

A call of `initSign` runs each file's decoder once on the `PrivateKey` and writes two `call` events: one with `"hookFiles": ["follow-keys"]` and the key's `objectId`, and one with `"hookFiles": ["inspect-keys"]` and its properties. If the argument is `null`, both hooks record the same content and share one event with `"hookFiles": ["follow-keys", "inspect-keys"]`.

Examples: [Java](./examples/android/java/07_multiple_hooks/), [native](./examples/android/native/07_multiple_hooks/), [Objective-C](./examples/ios/objc/07_multiple_hooks/), [Swift](./examples/ios/swift/07_multiple_hooks/)
