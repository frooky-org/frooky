# Event Filters

Filters decide which calls frooky records: by their arguments, their return value or their caller.

> [!TIP]
> [Best Practices](./best-practices.md#record-only-what-you-need) says which filter to choose, and how to check that it drops no call that you need.

<!-- TOC -->

- [Overview](#overview)
- [Conditions](#conditions)
- [Filter by Decoded Value](#filter-by-decoded-value)
  - [Argument Filters](#argument-filters)
  - [Return Filters](#return-filters)
  - [Limits Come Before Filters](#limits-come-before-filters)
  - [How Values Are Compared](#how-values-are-compared)
- [Filter by Caller](#filter-by-caller)
  - [Java Hooks](#java-hooks)
    - [The Caller and the Called Class](#the-caller-and-the-called-class)
  - [Native, Objective-C and Swift Hooks](#native-objective-c-and-swift-hooks)
  - [Pitfalls](#pitfalls)

<!-- /TOC -->

## Overview

With three settings, one for each part of a call:

| Filter by        | Setting                             | Where it is set                                     | Example: record only                          |
| ---------------- | ----------------------------------- | --------------------------------------------------- | --------------------------------------------- |
| An argument      | [`argFilter`](#argument-filters)    | On a parameter                                      | Calls that open a certain path                |
| The return value | [`returnFilter`](#return-filters)   | On `returns`                                        | Calls that failed                             |
| The caller       | [`callerFilter`](#filter-by-caller) | In the `settings` of a file, a collection or a hook | Calls from the app's own code, or from an SDK |

- **With several filters,** a call is only recorded if all of them match. To record it if one of them matches, declare the hook once for each filter: a call that several of these hooks record in the same way still has one event.
- **A dropped call still runs in the app,** but has no event. The [hook statistics](./cli.md#hook-statistics) (key `s`) count it as `Filtered`.
- **Only these three settings drop calls.** Decoders such as `fields` and `call`, and options such as `names`, change how a value is shown. If [no constant has the value](./decoders/named-decoders.md#constant-and-bitmask-decode-named-constants), the call is still recorded, with the number (`constant`) or the bits without a name as hex (`bitmask`).
- **Also without a filter,** a hooked method that calls another overload of itself or `super` on the same object has one event, for the outer call, if one hook matches both. With a hook for each of them, both calls have an event. See [Capture an Event](./under-the-hood/events.md#capture-an-event).
- **The fastest filter** is a `callerFilter`, as frooky checks it before it decodes anything. See [Best Practices](./best-practices.md#keep-the-app-fast-and-stable) for the times.

To see where a call comes from without filtering, record a [stack trace](./stack-traces.md).

## Conditions

Each filter has one condition. A `returnFilter` takes the same ones as an `argFilter`:

| Condition                             | Matches                                                                                                     | `argFilter`, `returnFilter` | `callerFilter` |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------- | :-------------------------: | :------------: |
| `{ equals: 7 }`                       | The whole value or name. In an `argFilter` or a `returnFilter` also a number or a boolean                   |             ✅              |       ✅       |
| `{ startsWith: com.app. }`            | Text that starts with this, e.g. all callers in a package                                                   |             ✅              |       ✅       |
| `{ contains: "token=" }`              | Text that contains this                                                                                     |             ✅              |       ✅       |
| `{ matches: "^(3\|5)$" }`             | A JavaScript regular expression, anywhere in the text unless it uses `^` and `$`, e.g. one of several names |             ✅              |       ✅       |
| `{ min: 10, max: 34 }`                | A number in this range, both included. Either can be left out                                               |             ✅              |       ❌       |
| `{ fields: { <name>: <condition> } }` | An object, map or struct whose named fields all match their conditions                                      |             ✅              |       ❌       |
| `{ not: <condition> }`                | Everything that the condition doesn't match, e.g. `{ not: { min: 10, max: 34 } }` below 10 or above 34      |             ✅              |       ✅       |

Text is compared case-sensitively. To ignore the case of a letter, write both forms into a regular expression, e.g. `{ matches: "[Tt]oken" }`. Put an expression with a backslash into single quotes, e.g. `'^lib(app|crypto)\.so$'`, as YAML rejects `\.` in double quotes. frooky skips a hook with an invalid regular expression, e.g. `(?i)text`, which JavaScript doesn't support, or with a `min` greater than `max`, and logs a warning.

## Filter by Decoded Value

An `argFilter` and a `returnFilter` compare the decoded value, so the decoder decides what a condition sees, see [How Values Are Compared](#how-values-are-compared). They only see the part that frooky decodes, see [Limits Come Before Filters](#limits-come-before-filters).

### Argument Filters

`argFilter` is a setting of a parameter:

```yaml
params:
  - [int, port, { argFilter: { max: 1024 } }]
  - [int, fd, { argFilter: { not: { equals: -1 } } }]
  - [java.lang.String, url, { argFilter: { not: { contains: "https://" } } }]
  - [java.lang.String, method, { argFilter: { matches: "^(GET|POST)$" } }]
```

To check specific fields of a decoded object, map or struct, use `fields`:

```yaml
javaClass: android.webkit.WebViewClient
hooks:
  - method: shouldInterceptRequest
    params:
      - [android.webkit.WebView, view]
      - [android.webkit.WebResourceRequest, request, { argFilter: { fields: { forMainFrame: { equals: true } } } }]
```

```json
{
  "type": "android.webkit.WebResourceRequest",
  "name": "request",
  "value": {
    "type": "...",
    "value": {
      "method": "GET",
      "requestHeaders": { "type": "...", "value": { "...": "..." } },
      "url": { "type": "android.net.Uri.StringUri", "value": "https://example.com/" },
      "forMainFrame": true,
      "redirect": false,
      "hasGesture": false
    }
  }
}
```

Only `forMainFrame` is checked, so other boolean fields such as `redirect` cannot match by accident. Write a name as the event shows it: for a [class that frooky knows](./decoders/java.md#known-types), the getter `isForMainFrame()` is `forMainFrame`.

If `fields` lists several entries, all of them must match. A missing field never matches, also one that frooky [leaves out because it is `null`](./decoders/named-decoders.md#fields-choose-the-fields-to-decode): with `not` inside `fields`, the call is dropped, and with `not` around `fields`, it is recorded. `fields` can be nested for inner objects and maps.

A parameter with `direction: inout` is compared by its value on entry, one with `direction: out` on return.

Examples: [Java](./examples/android/java/04_decoder_settings/03_arg_filter.yaml), [native](./examples/android/native/04_decoder_settings/02_arg_filter.yaml), [Objective-C](./examples/ios/objc/04_decoder_settings/03_arg_filter.yaml), [Swift](./examples/ios/swift/04_decoder_settings/03_arg_filter.yaml)

### Return Filters

`returnFilter` is a setting of the return value:

```yaml
module: libc.so
hooks:
  # only the files that can't be opened, and why
  - symbol: open
    returns: [int, { errno: true, returnFilter: { equals: -1 } }]
```

A native hook declares the type of the return value with it. The other hooks only have settings, e.g. `returns: { returnFilter: { equals: false } }`.

- **A call that throws isn't recorded,** as it has no return value.
- **A method or function that returns nothing** can't have a `returnFilter`: frooky doesn't install the hook, and logs a warning.
- **It makes the output smaller, but hardly saves time.** The return value is only known after the call, when the arguments and the stack trace are already recorded. Add an `argFilter` or a `callerFilter` if one of them can drop the call too.
- **It doesn't see the [`errno`](./decoders/settings.md#errno-add-the-error-code-of-a-failed-call).** For example, a `connect` on a non-blocking socket returns `-1` with `EINPROGRESS` while it goes on. Leave such events out afterwards: `jq -c 'select(.returnValue.errno.name != "EINPROGRESS")' output.ndjson`.
- **With [`set`](./set-values.md#where-set-applies),** it compares the value that the method or function returned, not the one the app gets.

Examples: [Java](./examples/android/java/04_decoder_settings/06_return_filter.yaml), [native](./examples/android/native/04_decoder_settings/04_return_filter.yaml), [Objective-C](./examples/ios/objc/04_decoder_settings/05_return_filter.yaml), [Swift](./examples/ios/swift/04_decoder_settings/05_return_filter.yaml)

### Limits Come Before Filters

frooky decodes a value up to [`maxLength`, `maxItems` and `maxDepth`](./decoders/settings.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values), and an `argFilter` or a `returnFilter` only compares this part. This is intended: the limits keep a hook fast, also for the calls that the filter drops.

```yaml
javaClass: java.net.URL
hooks:
  - method: $init
    params:
      - [java.lang.String, spec, { maxLength: 100, argFilter: { contains: "token=" } }]
```

| `token=` is in the URL              | `{ contains: "token=" }` | `{ not: { contains: "token=" } }` |
| ----------------------------------- | ------------------------ | --------------------------------- |
| Within the first 100 characters     | Recorded                 | Dropped                           |
| Only after the first 100 characters | Dropped                  | Recorded                          |
| Not at all                          | Dropped                  | Recorded                          |

- **The same applies** to the elements of a list and the entries of a map after `maxItems`, and to the fields of a nested value below `maxDepth`.
- **The defaults** apply too, if the hook file sets no limit, see [All Settings](./hook-files.md#all-settings).
- **To compare more of a value,** raise the limit on this parameter or return value only. frooky then decodes more on every call.

### How Values Are Compared

This applies to an `argFilter` and a `returnFilter`:

| Value                                                                                   | How it is compared                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A list                                                                                  | Matches if one element matches, e.g. `{ equals: O_CREAT }` with `decoder: { bitmask: openFlags }`. With `not`, no element may match. Only the texts, numbers and booleans in it are compared, and `fields` never matches a list                                                                                                                                                                                                                                                                                                                     |
| An object or map                                                                        | With `fields`, checks each named field (also nested). With another condition, matches if any field value at the top level matches, e.g. the `path` of `decoder: fd`                                                                                                                                                                                                                                                                                                                                                                                 |
| A value whose [type at runtime](./output.md#common-event-fields) isn't the declared one | By the value itself and not by its type, e.g. by the text of a `String` that is passed as a `java.lang.Object`                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `null`                                                                                  | Matches no condition, so it is only recorded with `not`. To record only `null`, e.g. an `fopen` that fails, use `{ not: { matches: "." } }`: every number, address and text matches the `.`, except for an empty text                                                                                                                                                                                                                                                                                                                               |
| A number                                                                                | `equals`, `min` and `max` compare the number, also if the event shows it as hex, as text or as the name of a constant: `{ equals: 0xc }` matches `"0xc"`. The name of a constant works too, e.g. `{ equals: DECRYPT_MODE }`, also if the event only has the number, as [several constants](./decoders/named-decoders.md#java-hooks-constants-with-the-same-value) have it. It is the only way in `fields`, e.g. `{ fields: { opmode: { equals: ENCRYPT_MODE } } }` for a `Cipher`. `startsWith`, `contains` and `matches` compare it as it is shown |
| A 32-bit integer                                                                        | `equals` compares the bits: `{ equals: 0x80000000 }` matches the `int` `-2147483648`, and `{ equals: -1 }` the `unsigned int` `4294967295`                                                                                                                                                                                                                                                                                                                                                                                                          |
| A `float`                                                                               | By the decimal number, e.g. `{ equals: 3.14 }`, although the event shows `3.140000104904175`                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| An integer beyond 2^53                                                                  | Write it in quotes: `{ equals: "9223372036854775807" }`. `min` and `max` can't be beyond 2^53                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| NaN and infinity                                                                        | `min` and `max` compare infinity. NaN is in no range, but matches its text: `{ equals: "NaN" }` in Java, `{ equals: "nan" }` otherwise                                                                                                                                                                                                                                                                                                                                                                                                              |
| A value cut by a [limit](#limits-come-before-filters)                                   | As the event shows it, with its marker: a text with `...` at the end, and a list or map with `"[truncated at 100]"` as one more element. So `equals` with the full text doesn't match: use `startsWith`, or raise `maxLength`                                                                                                                                                                                                                                                                                                                       |

## Filter by Caller

The framework, system libraries and SDKs call many methods and functions all the time. `callerFilter` only records the calls that **come from a certain place**, e.g. from the code of the app. It is a setting of a file, a hook collection or a hook. `null` removes the filter that a hook inherits.

A place in Java code is a class and its method, and in all other code the module, i.e. the library or the app itself:

| Hook                                 | A call comes from                                | frooky looks for it                                       |
| ------------------------------------ | ------------------------------------------------ | --------------------------------------------------------- |
| Java                                 | A method, `<class>.<method>`                     | On the whole Java stack, without the hooked method itself |
| Native, Objective-C, Swift (preview) | A module, by its name, e.g. `libapp.so`, `MyApp` | Only at the direct caller                                 |

So one filter can't fit Java and native hooks. In a file with both, set it per hook collection, not at the top of the file: a Java hook with the name of a module as its filter records no call.

It works without `javaStackTrace` and `nativeStackTrace`, and `maxStackFrames` doesn't limit it.

### Java Hooks

```yaml
javaClass: org.owasp.mastestapp.MastgTest
settings:
  callerFilter: { startsWith: org.owasp.mastestapp.ThirdPartySdk. }
hooks:
  - trackEvent
```

This records the `trackEvent` calls that go through an SDK, but not those the app makes directly.

The [conditions](#conditions) compare the name of each method on the stack, `<class>.<method>`, e.g. `com.myapp.LoginActivity.onCreate`:

- **End a package or a class with a dot:** `startsWith: com.myapp.` matches the package with its subpackages, and `startsWith: com.myapp.LoginActivity.` the class with its nested classes. Without the dot, `com.myapp` also matches `com.myapp2`. This is the package of the classes, which can differ from the package name that `-f` takes.
- **A constructor** is `$init`, and a nested class has a `.` or `$`: `com.myapp.PluginLoader.$init`, `com.myapp.Outer.Inner.run`. File and line aren't compared.
- **To record the calls of all code except that of the platform, AndroidX and Kotlin,** e.g. if you don't know the packages of the app, use a regular expression. Keep `com.android.internal` in it, as it is on every stack of the main thread:

  ```yaml
  settings:
    callerFilter: { matches: '^(?!(android|androidx|com\.android\.internal|java|javax|kotlin|kotlinx|dalvik|libcore|sun)\.)' }
  ```

- **The filter says where a call comes from, and not which class it reaches,** see [below](#the-caller-and-the-called-class).
- **Indirect calls count.** If the app calls OkHttp and that calls `Cipher.init`, a filter on the app's package records the call. A call on a framework thread without any method of the app on its stack is dropped.
- **With `not`, no method on the stack may match.** `{ not: { startsWith: com.sdk. } }` drops the calls an SDK causes, but `{ not: { startsWith: android. } }` drops nearly all calls, as the framework is at the bottom of most stacks.
- **In a coroutine of Kotlin,** name a class or a package, and not a method: after the coroutine has waited, its callers [aren't on the stack anymore](./stack-traces.md#java-stack-traces-in-coroutines).
- **Calls whose stack can't be read** are dropped, see [Skipped Stack Traces](./stack-traces.md#skipped-stack-traces).
- **With an `argFilter` too,** the `callerFilter` is checked first. If another hook of the method has no `callerFilter`, frooky decodes and checks the arguments with an `argFilter` before that. The first calls from a new place in the app take longest, as frooky then reads the names of the methods on the stack.

#### The Caller and the Called Class

An app checks the certificates of its servers with an `X509TrustManager`. This is a class of the app or, by default, one of Android. This hook records each check that the code of the app causes, whichever class does it:

```yaml
javaClass: javax.net.ssl.X509TrustManager
settings:
  callerFilter: { startsWith: org.owasp.mastestapp. }
hooks:
  - checkServerTrusted
```

So frooky has to hook the classes of Android too, although the filter names the app. To record the checks of the app's own class instead, name its package in `javaClass`:

```yaml
javaClass: org.owasp.mastestapp.**
hooks:
  - checkServerTrusted
```

| The connection is opened by | The certificate is checked by | `callerFilter` for the package | `javaClass` for the package |
| --------------------------- | ----------------------------- | :----------------------------: | :-------------------------: |
| The app                     | Android                       |               ✅               |             ❌              |
| The app                     | A class of the app            |               ✅               |             ✅              |
| Other code, e.g. an SDK     | Android                       |               ❌               |             ❌              |
| Other code, e.g. an SDK     | A class of the app            |               ❌               |             ✅              |

### Native, Objective-C and Swift Hooks

```yaml
module: libc.so
settings:
  callerFilter: { equals: libreceiveString.so }
hooks:
  - fopen
  - unlink
```

| Caller                               | Return address in                         | Recorded |
| ------------------------------------ | ----------------------------------------- | :------: |
| `read_status()` → `fopen`            | `libreceiveString.so`                     |    ✅    |
| `delete_cache()` → `unlink`          | `libreceiveString.so`                     |    ✅    |
| ART or a framework library → `fopen` | e.g. `libart.so`, `libandroid_runtime.so` |    ❌    |

- **Only the module that calls directly is compared,** by its name and not its path. The filter needs no stack walk, so it is cheap and also works in calls whose stack trace is [skipped](./stack-traces.md#skipped-stack-traces). It runs before any value is decoded.
- **Java callers aren't seen.** If Java code causes a native call, the caller is `libart.so`, the library of the JNI method or JIT-compiled code. Hook the Java API instead, e.g. `FileInputStream`, or record the `javaStackTrace` and filter the events afterwards.
- **On iOS,** the caller of an Objective-C method is the module that sends the message. A call from inside a framework has that framework as its caller.
- **With `not`,** all other callers are recorded, also code outside any module.
- **frooky warns if the filter matches no loaded module,** e.g. because of a misspelled name. No call is recorded until a matching module is loaded.

### Pitfalls

| Pitfall                             | What to do                                                                                                                                                       |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `matches` with `Outer\.Inner`       | Finds no Java caller, as the name on the stack is `Outer$Inner`. Write `Outer.Inner`                                                                             |
| Calls inside libc                   | libc's `fopen` calls `open` itself, so the caller of that `open` is `libc.so`. Hook the function the app calls                                                   |
| Fortified calls (`_FORTIFY_SOURCE`) | The app calls checked variants, e.g. `__open_2` for `open`, or `__memset_chk` for `memset`. Hook them as well                                                    |
| Inlined calls                       | The compiler replaces small calls, e.g. `memset(buf, 0, 16)`, by a few instructions. They can't be hooked                                                        |
| Tail calls                          | After `return memset(...)`, the return address can belong to the caller's caller                                                                                 |
| Debug builds of iOS apps            | Since Xcode 16, the app's code is in `MyApp.debug.dylib`, so `{ equals: MyApp }` records nothing. Write `{ startsWith: MyApp }`, which also fits a release build |

Examples: [Java](./examples/android/java/05_hook_settings/02_caller_filter.yaml), native on [Android](./examples/android/native/05_hook_settings/02_caller_filter.yaml) and [iOS](./examples/ios/native/05_hook_settings/02_caller_filter.yaml), [Objective-C](./examples/ios/objc/05_hook_settings/02_caller_filter.yaml), [Swift](./examples/ios/swift/05_hook_settings/02_caller_filter.yaml)
