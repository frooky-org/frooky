# Forms, Settings, Decoders and Filters

What applies to every kind of hook.

## The File

```yaml
metadata: # optional, changes nothing about the hooks
  id: crypto-keystore-and-cipher
  name: Keystore and Cipher
  platform: Android # Android or iOS
  description: Records which keys the app creates and which ciphers use them.

settings: # optional, defaults for every hook of the file
  maxStackFrames: 3

types: # optional: how all values of a class or a type are decoded, in every kind of hook
  com.example.Session: { decoder: { fields: [token, user] } }

hookCollections: # required
  - javaClass: javax.crypto.Cipher
    hooks:
      - doFinal
```

`metadata` takes these fields, all optional. frooky passes them on to the output and doesn't act on them, except for `id` and `platform`:

| Field                           | Value                                                                                                      |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `id`                            | Letters, digits, `.`, `_` and `-`. Every event names its hook files by it. Unique among the files of a run |
| `name`, `description`, `author` | Text                                                                                                       |
| `platform`                      | `Android` or `iOS`                                                                                         |
| `tags`, `references`            | Lists of texts, e.g. `[MASVS-CRYPTO-1, CWE-327]` and links                                                 |
| `version`                       | A whole number                                                                                             |
| `severity`                      | `info`, `low`, `medium`, `high` or `critical`                                                              |
| `custom`                        | A map with fields of your own, e.g. `cwe: 327`                                                             |

frooky rejects every other key, in `metadata` and everywhere else, e.g. a misspelled `callerFilters`. See [Metadata](https://github.com/frooky-org/frooky/blob/main/docs/hook-files.md#metadata).

## Forms

Every hook, parameter and native return value has a compact and a verbose form with the same meaning:

| You declare                    | Compact                           | Verbose                                                                       |
| ------------------------------ | --------------------------------- | ----------------------------------------------------------------------------- |
| A hook                         | `- doFinal`                       | `- method: doFinal` (native: `symbol` or `offset`)                            |
| A hook with settings           | `- [doFinal, { maxLength: 64 }]`  | `- method: doFinal` with `settings: { maxLength: 64 }`                        |
| A parameter, only its type     | `- int`                           | `- { type: int }`                                                             |
| A parameter with a name        | `- [int, fd]`                     | `- { type: int, name: fd }`                                                   |
| A parameter with settings      | `- [int, { decoder: fd }]`        | `- { type: int, settings: { decoder: fd } }`                                  |
| A parameter with both          | `- [int, fd, { decoder: fd }]`    | `- { type: int, name: fd, settings: { decoder: fd } }`                        |
| A native return value          | `returns: [int, { errno: true }]` | `returns: { type: int, settings: { errno: true } }`                           |
| A return value of another kind | `returns: { decoder: hex }`       | `returns: { settings: { decoder: hex } }`, as these hooks need no return type |

`params`, `returns` and a hook's own `settings` need the long form of the hook (`method`, `symbol` or `offset`).

**YAML rules:**

| Rule                                      | Example                             | Otherwise                                               |
| ----------------------------------------- | ----------------------------------- | ------------------------------------------------------- |
| Quote a value that starts with `*`        | `"*Final"`                          | YAML reads it as an alias                               |
| Quote a type that contains `[]`           | `"byte[]"`, `"[Int]"`               | YAML reads it as a list                                 |
| Quote an Optional type, but not a pointer | `"String?"`, `const char *`         | `*` is only syntax at the start of a value              |
| Quote an Objective-C method               | `"-setObject:forKey:"`              | YAML reads `-` and `:` as syntax                        |
| Start every hook with its own `-`         | `- symbol: open`, `- symbol: close` | A key is set twice, and frooky rejects the file         |
| Put each parameter with a name in `[...]` | `params: [[int, fd]]`               | `[int, fd]` is two parameters, of the types `int`, `fd` |

## Several Hooks on One Method or Function

Several hooks, also from different hook files, can hook the same method or function. It still runs once per call:

- **Each hook records the call in its own scope,** with its own `params`, `returns` and `settings`, and the `types` of its file. Hooks that record it in exactly the same way share one event, which lists their hook files in `hookFiles`. A hook that shows the call differently has its own event, so one call can have several.
- **Each hook applies its own filters.** If one drops the call, the others still record it, and the event only lists their hook files.
- **Don't write a general and a specific hook for the same call** unless you want both events, e.g. `- init` next to an `init` with `params`: a call of that overload is recorded twice.
- **Two native symbols can be the same function,** e.g. `memcpy` and `memmove` in some C libraries. Hooking both records each call twice, and frooky warns.

More: [Multiple Hooks on the Same Method or Function](https://github.com/frooky-org/frooky/blob/main/docs/multiple-hooks.md).

## Settings

`settings` can be set on the file, a hook collection, a hook, and a parameter or return value. Each has its own scope (`settings` and `types` of a file never affect other hook files in the same run; limit settings and `byteFormat` flow into nested values, while `decoder` applies only to its single value), and the closest level wins. `types` takes `decoder`, `maxLength`, `maxItems`, `maxDepth`, `maxBytesRead`, `byteFormat`, `objectId` and, for C types in the form `[type, { settings }]`, a `slice` with numbers, which win over those of the hook, but not over those of a parameter or return value. frooky rejects a setting in a place where it can't work. In a Swift hook, `slice` only works on pointers, and `set` only on some types: on others, frooky logs a warning. See [Settings Precedence](https://github.com/frooky-org/frooky/blob/main/docs/hook-files.md#settings-precedence).

| Setting            |  Default  | What it does                                                                   | File, collection, hook | Parameter | Return value |
| ------------------ | :-------: | ------------------------------------------------------------------------------ | :--------------------: | :-------: | :----------: |
| `callerFilter`     |     -     | Only record the calls of matching callers                                      |           ✅           |    ❌     |      ❌      |
| `argFilter`        |     -     | Only record the calls whose argument matches                                   |           ❌           |    ✅     |      ❌      |
| `returnFilter`     |     -     | Only record the calls whose return value matches                               |           ❌           |    ❌     |      ✅      |
| `javaStackTrace`   |  `false`  | Record the Java stack of the call. Android only                                |           ✅           |    ❌     |      ❌      |
| `nativeStackTrace` |  `false`  | Record the native stack of the call. Not on Java hooks                         |           ✅           |    ❌     |      ❌      |
| `maxStackFrames`   |    `5`    | Frames to record per stack                                                     |           ✅           |    ❌     |      ❌      |
| `installEarly`     |  `false`  | Android native hooks: install the hook without waiting for `targetReady`       |           ✅           |    ❌     |      ❌      |
| `maxLength`        |  `1000`   | Characters of a text, or bytes of a buffer                                     |           ✅           |    ✅     |      ✅      |
| `maxItems`         |   `100`   | Elements of a list or map                                                      |           ✅           |    ✅     |      ✅      |
| `maxDepth`         |   `10`    | Levels of nested values                                                        |           ✅           |    ✅     |      ✅      |
| `maxBytesRead`     | `1048576` | Bytes to read for a decoder that needs the whole value (e.g. `sha256`)         |           ✅           |    ✅     |      ✅      |
| `byteFormat`       |  `auto`   | Show all buffers as text (`string`) or `hex`. `auto`: text if printable        |           ✅           |    ✅     |      ✅      |
| `objectId`         |  `false`  | Add the id of an object, the same as in the events about it                    |           ✅           |    ✅     |      ✅      |
| `decoder`          |     -     | Use this decoder instead of the one frooky picks. Wins over `byteFormat`       |           ❌           |    ✅     |      ✅      |
| `direction`        |   `in`    | Decode the argument on entry (`in`), on return (`out`) or both (`inout`)       |           ❌           |    ✅     |      ❌      |
| `slice`            |     -     | Decode only the part of the argument that holds the data. In Swift on pointers |           ❌           |    ✅     |      ❌      |
| `errno`            |  `false`  | Native hooks: add the C error code of a failed call                            |           ❌           |    ❌     |      ✅      |
| `set`              |     -     | Give the app this fixed value instead. In Swift numbers, `Bool`, `String`      |           ❌           |    ✅     |      ✅      |

- **`direction`:** an argument decoded on entry is in `argsIn` of the event, one decoded on return in `argsOut`. Use `out` for a buffer or an `NSError **` that the callee fills, and `inout` only if it changes the value, as frooky then decodes it twice.
- **`slice: { offset, length }`:** each is the name of another parameter (unique in the hook, an integer or in C a pointer to one), a number, or `$ret` (the return value, only with `direction: out`). frooky rejects a name that the hook doesn't have. It only works on arrays, buffers and pointers: on an `int`, a `String` or a `List`, frooky skips the hook, as with a length that is no integer. If only the call fills the length, e.g. an `int *` with `direction: out`, the buffer needs `direction: out` too.
- **`slice` says which part is the data, `maxLength` how much of it to show:** `{ slice: { length: len }, maxLength: 256 }`.

## Decoders

Most values need no decoder. The first of these decides how a value is shown, in every kind of hook:

1. Its own `decoder`, which counts for this value only
2. An entry in `types`, for every value of the type in the file, also for nested ones
3. The types that frooky knows, e.g. `Intent` or `struct stat`, and every `Map` and list by its elements
4. A rule: an object by its own `toString()` or `description`, otherwise by its class and id

A decoder that doesn't fit is left out with a warning, and the next one decides. Keys of a map are never changed. See [How frooky Chooses a Decoder](https://github.com/frooky-org/frooky/blob/main/docs/decoders/README.md#how-frooky-chooses-a-decoder).

| Decoder                              | Java | Native | Objective-C | Swift (preview) | Shows                                                                                                                               |
| ------------------------------------ | :--: | :----: | :---------: | :-------------: | ----------------------------------------------------------------------------------------------------------------------------------- |
| `string`                             |  ✅  |   ✅   |     ✅      |       ✅        | Bytes as text                                                                                                                       |
| `hex`                                |  ✅  |   ✅   |     ✅      |       ✅        | Bytes or a number as hex                                                                                                            |
| `base64`                             |  ✅  |   ✅   |     ✅      |       ✅        | Base64 text or bytes as the bytes it encodes                                                                                        |
| `constant`                           |  ✅  |   ✅   |     ✅      |       ✅        | An integer as the name of its constant                                                                                              |
| `bitmask`                            |  ✅  |   ✅   |     ✅      |       ✅        | Combined flags in an integer as the names of those that are set                                                                     |
| `sha256`                             |  ✅  |   ✅   |     ✅      |       ✅        | A checksum in place of the bytes, which frooky calculates, to find a known key or file                                              |
| `{ fields: [a, [b, name]] }`         |  ✅  |   ✅   |     ✅      |       ✅        | These fields of an object or a struct. `fields`: all                                                                                |
| `elements`                           |  ✅  |   ✅   |     ✅      |       ✅        | Each element of a list, an array or a map. **Can run code of the app**, if the app has written the list or map itself               |
| `{ call: [getA, [isB, name]] }`      |  ✅  |   ❌   |     ✅      |      some       | What these methods return. Only methods without arguments. **Runs code of the app, which can change what it does**: prefer `fields` |
| `fd`, `utf16`, `nullTerminatedArray` |  ❌  |   ✅   |  C values   |       ❌        | See [native.md](./native.md)                                                                                                        |

A field or a method can have settings of its own, like a parameter: `{ fields: [token, [key, { decoder: hex }]] }`.

Use `constant` for one of several values, and `bitmask` only for flags that are combined with `|`. If some of the bits hold a number, `bitmask` can show one without a name as several constants: use `hex` for such a value.

`constant` and `bitmask` take their names from one of these sources:

| Source                          | Hooks                             | Example                                                                                |
| ------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------- |
| A map in the `decoder`          | All                               | `{ decoder: { constant: { AF_INET: 2, AF_INET6: 10 } } }`                              |
| The constants of a class        | Java                              | `{ decoder: { constant: { names: "*_MODE" } } }`, see java.md                          |
| An enum of Apple's, by its type | Objective-C, Swift, native on iOS | `[LAPolicy, policy]`, or `{ decoder: { constant: { enum: LAPolicy } } }` on an integer |
| Constants of system calls       | Native, Objective-C               | `{ decoder: { bitmask: openFlags } }`                                                  |

## Filters

| You want                                           | Use                                    |
| -------------------------------------------------- | -------------------------------------- |
| Only calls with certain values, e.g. one path      | `argFilter` on the parameter           |
| Only calls with certain results, e.g. failed ones  | `returnFilter` on `returns`            |
| Only calls from the app's own code, or from an SDK | `callerFilter` in the `settings`       |
| To see where a call comes from                     | `javaStackTrace` or `nativeStackTrace` |

With several filters, a call is only recorded if all of them match. A dropped call still runs in the app, but has no event. Each filter takes one condition, and a `returnFilter` the same ones as an `argFilter`:

| Condition                             | Matches                                                                                   | `argFilter`, `returnFilter` | `callerFilter` |
| ------------------------------------- | ----------------------------------------------------------------------------------------- | :-------------------------: | :------------: |
| `{ equals: 7 }`                       | The whole value or name. In an `argFilter` or a `returnFilter` also a number or a boolean |             ✅              |       ✅       |
| `{ startsWith: com.app. }`            | Text that starts with this                                                                |             ✅              |       ✅       |
| `{ contains: "token=" }`              | Text that contains this                                                                   |             ✅              |       ✅       |
| `{ matches: "^(3\|5)$" }`             | A JavaScript regular expression, anywhere in the text unless it uses `^` and `$`          |             ✅              |       ✅       |
| `{ min: 10, max: 34 }`                | A number in this range, both included. Either can be left out                             |             ✅              |       ❌       |
| `{ fields: { <name>: <condition> } }` | An object, map or struct whose named fields all match their conditions                    |             ✅              |       ❌       |
| `{ not: <condition> }`                | Everything that the condition doesn't match                                               |             ✅              |       ✅       |

Text is compared case-sensitively. For several names, use `matches`. Inline flags such as `(?i)` are invalid.

**`argFilter`** compares the decoded value, so set it together with the decoder that makes the value comparable:

```yaml
- javaClass: java.net.URL
  hooks:
    - method: $init
      params:
        - [java.lang.String, spec, { argFilter: { not: { startsWith: "https://" } } }]
```

- **Specific fields of an object, map or struct:** `{ argFilter: { fields: { forMainFrame: { equals: true } } } }` checks only the named fields (also nested), by their names in the event: `isForMainFrame()` of a `WebResourceRequest` is `forMainFrame`. Missing fields never match, even with `not` inside `fields`, also those that frooky leaves out because they are `null`, e.g. of an `Intent`.
- **Internal overload or `super` delegation:** when a hooked method delegates to another overload of itself or `super` on the same object, frooky records only the outer call, if one hook matches both. With a hook for each of them, both have an event.
- **Limits come before filters:** a filter only compares what `maxLength`, `maxItems` and `maxDepth` leave of a value, also with their defaults. For a match after the limit, `{ contains: "token=" }` drops the call, and `{ not: { contains: "token=" } }` records it. Raise the limit on this value only if the match can be further back.
- A list matches if one element matches, e.g. `{ equals: O_CREAT }` with `decoder: { bitmask: openFlags }`.
- `null` matches no condition, so it is only recorded with `not`. `{ not: { matches: "." } }` records only `null`.
- To record a call if one of two filters matches, declare the hook once for each filter.
- Put a regular expression with a backslash into single quotes: YAML rejects `\.` in double quotes.
- Write a whole number beyond 2^53 in quotes.

**`returnFilter`** compares the decoded return value in the same way:

```yaml
- module: libc.so
  hooks:
    - symbol: open
      returns: [int, { errno: true, returnFilter: { equals: -1 } }]
```

- A call that throws has no return value, so it isn't recorded. Leave the filter out if exceptions matter.
- It is checked after the call, so it cuts noise but hardly saves time.
- `set` on `returns`, and a `set` with `direction: out`, only apply to the calls it matches, every other `set` to all.
- It doesn't see the `errno`: a `connect` on a non-blocking socket also returns `-1` with `EINPROGRESS`.

**`callerFilter`** depends on the kind of hook:

|               | Java hooks                                                                                   | Native, Objective-C and Swift hooks                        |
| ------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Compares      | `<class>.<method>` of every method on the Java stack                                         | The name of the module that calls directly                 |
| Example       | `{ startsWith: org.owasp.mastestapp. }`                                                      | `{ equals: libapp.so }`, `{ startsWith: MyApp }`           |
| Indirect call | Recorded: the app's method is further up the stack                                           | Dropped: the caller is the library or framework in between |
| With `not`    | No method on the stack may match. `{ not: { startsWith: android. } }` drops nearly all calls | All other callers, also code outside any module            |
| Time          | Reads the Java stack on every call                                                           | Needs no stack walk, and runs before any value is decoded  |

| Pitfall                             | What to do                                                                                          |
| ----------------------------------- | --------------------------------------------------------------------------------------------------- |
| `startsWith: com.myapp`             | Also matches `com.myapp2`. End a package or class with a dot                                        |
| `matches` with `Outer\.Inner`       | Finds no Java caller, as the name on the stack is `Outer$Inner`. Write `Outer.Inner`                |
| Debug builds of iOS apps            | Since Xcode 16, the app's code is in `MyApp.debug.dylib`. Write `{ startsWith: MyApp }`             |
| Calls inside libc                   | libc's `fopen` calls `open` itself, so the caller of that `open` is `libc.so`                       |
| Fortified calls (`_FORTIFY_SOURCE`) | The app calls checked variants, e.g. `__open_2` for `open`. Hook them as well                       |
| Inlined calls                       | The compiler replaces small calls, e.g. `memset(buf, 0, 16)`, by instructions. They can't be hooked |

## Stack Traces

Stack traces are off by default. Set them on the hook that needs them, with `maxStackFrames`:

```yaml
- javaClass: javax.crypto.Cipher
  hooks:
    - [getInstance, { javaStackTrace: true, maxStackFrames: 3 }]
```

| Setting            | Works in                                                                            | Shows                                                                                    | Format of a frame                                                   |
| ------------------ | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `javaStackTrace`   | **Android:** Java and native hooks                                                  | The Java methods that led to the call. None on a native thread without Java on its stack | `<class>.<method> (<file>:<line>)`                                  |
| `nativeStackTrace` | **Android:** native hooks<br>**iOS:** native, Objective-C and Swift (preview) hooks | The native functions that led to the call, also Objective-C and Swift methods            | `<symbol>+<offset> (<module>:<address>)`, on iOS without the offset |

A stack trace starts with the caller, without the hooked method or function. A native method of Java has the line `-2`. A native frame without a symbol starts with its offset in the module, and one outside any module has `null` as its module.

If frooky can't walk the stack safely, e.g. in a signal handler, the event has `"stackTrace": { "skipped": "<reason>" }`.

More: [Hook Files](https://github.com/frooky-org/frooky/blob/main/docs/hook-files.md), [Decoders](https://github.com/frooky-org/frooky/blob/main/docs/decoders/README.md), [Named Decoders](https://github.com/frooky-org/frooky/blob/main/docs/decoders/named-decoders.md), [Decoder Settings](https://github.com/frooky-org/frooky/blob/main/docs/decoders/settings.md), [Event Filters](https://github.com/frooky-org/frooky/blob/main/docs/event-filters.md), [Stack Traces](https://github.com/frooky-org/frooky/blob/main/docs/stack-traces.md), [Set Values](https://github.com/frooky-org/frooky/blob/main/docs/set-values.md).
