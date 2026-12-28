# Best Practices

How to write a hook file that answers your question, that others can read, and that keeps the app fast and stable. The chapters follow the order in which you write one.

<!-- TOC -->

- [Hook the Calls That Answer Your Question](#hook-the-calls-that-answer-your-question)
- [Copy the Official Declaration](#copy-the-official-declaration)
- [Write Readable Hook Files](#write-readable-hook-files)
- [Make the Events Readable](#make-the-events-readable)
- [Record Only What You Need](#record-only-what-you-need)
  - [Filter Out Other Calls](#filter-out-other-calls)
  - [Keep the App Fast and Stable](#keep-the-app-fast-and-stable)
- [Spawn the App to Record Its Startup](#spawn-the-app-to-record-its-startup)
- [Change Values Only on Purpose](#change-values-only-on-purpose)
- [Check the Result](#check-the-result)

<!-- /TOC -->

## Hook the Calls That Answer Your Question

1. **Start with a question,** e.g. "does the app encrypt with AES in ECB mode?", and hook the fewest calls that answer it.
2. **Hook where the value is readable:** the call that has the plaintext, the key or the path as an argument, and not one below it that only sees bytes.
3. **Hook public APIs,** so that the hook file works with every app that uses them. A class of the app, an `offset` or a filter for the app's package ties it to one app: say so in a comment.
4. **Hook what the app calls itself.** For example, `fopen` calls `open` inside the C library, so a hook on `open` with a `callerFilter` for the app's library doesn't record it. An app can also call a checked variant, e.g. `__open_2`, see [Pitfalls](./event-filters.md#pitfalls).

Then use the simplest hook that answers the question:

```yaml
hookCollections:
  # 1. Only the name: every overload, and the known parameters of a native function
  - module: libssl.so
    hooks:
      - SSL_write

  # 2. With parameters: one overload, with names in the events
  - javaClass: android.content.SharedPreferences.Editor
    includeSubclasses: true
    hooks:
      - method: putString
        params:
          - [java.lang.String, key]
          - [java.lang.String, value]

  # 3. With settings: the name of the constant and not its number
  - javaClass: android.webkit.WebSettings
    includeSubclasses: true
    hooks:
      - method: setMixedContentMode
        params:
          - [int, mode, { decoder: { constant: { names: "MIXED_CONTENT_*" } } }]
```

## Copy the Official Declaration

- **Take names and types from the documentation or the header,** e.g. `const struct sockaddr *` and not `void *`, and don't guess. With a wrong name, frooky doesn't find the method or function, and a wrong C type gives a wrong value.
- **Hook the public class, also if private classes implement it.** With `includeSubclasses: true`, a hook on an [interface or an `abstract` class](./java-hook-declaration.md#subclasses-abstract-classes-and-interfaces) in Java, e.g. `HostnameVerifier`, or on a [class cluster](./objc-hook-declaration.md#subclasses-and-class-clusters) in Objective-C, e.g. `NSData`, includes them.
- **Check the overloads of a Java or Swift method.** `params` selects one of them, and the name alone hooks all.
- **Use only the name of a [known C function](./known-functions.md).** frooky has its parameters and the lengths of its buffers.
- **Declare `params` and `returns` of every other C function,** as frooky otherwise only records that it was called. Type names and structs of a library go into [`types`](./decoders/README.md#types-decode-all-values-of-a-type).
- **Prefer an Objective-C API to a Swift one** if both answer the question, as Swift hooks are a preview. An Objective-C hook on a Swift class isn't a replacement: it [misses the calls](./objc-hook-declaration.md#swift-classes) that Swift code makes directly.

## Write Readable Hook Files

Somebody who doesn't know the app should understand what a hook file records, and why. This one works, but leaves questions open:

```yaml
hookCollections:
  - javaClass: javax.crypto.Cipher
    hooks:
      - method: init
        params: [{ type: int, settings: { decoder: { constant: { names: "*_MODE" } } } }, java.security.Key]
        settings: { javaStackTrace: true, maxStackFrames: 1 }
      - [doFinal, { javaStackTrace: true, maxStackFrames: 1 }]
```

The same hooks, easier to read:

```yaml
metadata:
  id: crypto-cipher-usage
  name: Cipher Usage
  platform: Android
  description: Records the mode and the key of each Cipher, the data it processes, and where the app uses it.

hookCollections:
  # Docs: https://developer.android.com/reference/javax/crypto/Cipher
  - javaClass: javax.crypto.Cipher
    settings:
      javaStackTrace: true
      maxStackFrames: 1
    hooks:
      # Only the overload without parameters such as an IV, as ECB has none.
      - method: init
        params:
          - [int, opmode, { decoder: { constant: { names: "*_MODE" } } }]
          - [java.security.Key, key]
      - doFinal
```

**Content:**

- **One file per question,** as several files can [run together](./cli.md#several-hook-files).
- **Describe the file in its [`metadata`](./hook-files.md#metadata):** an `id`, which names the file in each event, and a `description` of what the events show. A file that looks for a risk also has `tags`, `severity` and `references`, e.g. to the CWE.
- **Link the documentation** of a public API in a `# Docs:` comment above its collection, so that a reader can check the declaration: the method if the collection hooks only one, and the class otherwise.
- **Write each setting once,** at the [highest level](./hook-files.md#settings-precedence) where it applies, and override it only for an exception.
- **Order the collections as the app uses them,** e.g. first the key generation, then `init`, then `doFinal`.
- **Comment the reason,** e.g. for a filter or a chosen overload, and not what the hook says itself.

**Format:**

- **Settings** have one line per key. Only a single setting that isn't nested is inline, e.g. `returns: { decoder: hex }`.
- **Parameters** have one line each, also if there is only one, with their settings inline. `params: [int, fd]` declares two parameters, of the types `int` and `fd`, and not an `int` with a name.
- **An empty line** separates the top-level keys and the hook collections.
- **No spaces inside square brackets:** `[int, opmode]`.
- **Quotes only where YAML needs them:** `const char *` needs none, `"byte[]"`, `"*_MODE"` and `"-setObject:forKey:"` do.

## Make the Events Readable

- **Name the parameters.** The events show the names. A Swift hook takes them from the labels, and a known function has them already.
- **Show numbers by their meaning:** [`constant`](./decoders/named-decoders.md#constant-and-bitmask-decode-named-constants) for one constant, `bitmask` for combined flags. If another class declares the constants, name it with `class`.
- **Add a decoder only if you need it.** Run the hook without one first, as frooky [chooses one](./decoders/README.md#how-frooky-chooses-a-decoder) by the type.
- **Choose what an object shows** with [`fields`](./decoders/named-decoders.md#fields-choose-the-fields-to-decode), or with [`call`](./decoders/named-decoders.md#call-call-methods-of-an-object) for what its getters return.
- **Declare a type once in [`types`](./hook-files.md#types)** if several hooks get it, or if frooky doesn't know it, e.g. a [struct](./decoders/native.md#structs) of a native library.
- **Decode only the data of a buffer:** [`slice`](./decoders/settings.md#slice-decode-only-the-part-with-the-data) if another parameter has its length, and [`direction: out`](./decoders/settings.md#direction-declare-the-time-of-decoding) if the function fills it.

## Record Only What You Need

Fewer events are easier to read, and each hooked call takes time.

### Filter Out Other Calls

- **Take the [filter](./event-filters.md) that fits the question:** `argFilter` for certain values, `returnFilter` for certain results, `callerFilter` for the calls of certain code. A `returnFilter` saves no time, as it is only checked after the call. For the others, see the [table below](#keep-the-app-fast-and-stable).
- **A `callerFilter` depends on the kind of hook.** A Java hook compares the classes and methods on the stack, all others the [module of the direct caller](./event-filters.md#native-objective-c-and-swift-hooks). In a file with both, set it per hook collection.
- **End a package with a dot:** `startsWith: com.example.app` also matches `com.example.app2`.
- **Run once without the filter** and compare the events, as a dropped call leaves no trace.
- **Avoid two hooks for the same call,** e.g. `- init` next to an `init` with `params`: they [record it twice](./multiple-hooks.md) if they show it differently.

### Keep the App Fast and Stable

What counts is the time per call times the number of calls. The app calls `open` all the time, so this hook only records what the question needs:

```yaml
hookCollections:
  - module: libc.so
    settings:
      callerFilter: { equals: libapp.so } # only calls from the app's own library
    hooks:
      - symbol: open # one function, not a pattern such as "open*"
        params:
          - [const char *, path, { argFilter: { startsWith: /data/ } }]
```

| Rule                                                                                                                                                                                                                                          | Time per call                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **Hook what the app calls rarely,** and one method instead of a pattern such as `"*"`                                                                                                                                                         | A function of 1 µs takes 4.5-6.8 times as long with a simple native hook                                                    |
| **Hook the native function** and not the Java method for frequent calls, if both show the same                                                                                                                                                | 13-21 µs for a native hook that decodes two arguments and the return value, 70-110 µs for such a Java hook                  |
| **Filter native, Objective-C and Swift hooks by `callerFilter`,** without a stack trace, which makes this filter slower                                                                                                                       | 0.18-2.5 µs for a call that a `callerFilter` drops, 3.9-8.6 µs for an `argFilter`                                           |
| **Filter Java hooks by `argFilter`,** as a `callerFilter` reads the Java stack in every call                                                                                                                                                  | 24-44 µs for a Java call that an `argFilter` drops, 39-68 µs for a `callerFilter`                                           |
| **Declare only the parameters that you look at** in native hooks                                                                                                                                                                              | 1.6-7 µs more for each parameter or return value                                                                            |
| **Use `direction: inout` only for a buffer that the function changes**                                                                                                                                                                        | 7.8-15 µs for a buffer of 16 bytes, as frooky decodes it twice                                                              |
| **Record [stack traces](./stack-traces.md) only to see where a call comes from:** on single hooks, with a filter and a low `maxStackFrames`. Native ones take longest on [Android's main thread](./under-the-hood/performance.md#stack-trace) | 6.2-23 µs more with `nativeStackTrace`, 20-24 µs more with `javaStackTrace` in Java hooks, and again when the event is sent |
| **Lower [`maxLength` and `maxItems`](./decoders/settings.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values)** if the start of a large value is enough, or show only some of its `fields`                                       | 0.79-1.3 ms for a Java list with 100 texts, 2.9-6.8 µs for a short text                                                     |

- **Thousands of hooks,** e.g. of a pattern, make an Android app start later, as it [waits for them](./hook-installation-timing.md#targetready).
- **Some functions are risky to hook,** e.g. `open`, `read` or `malloc`. frooky doesn't block them, but a hook on them can crash or freeze the app, see [Low-Level Functions](./app-stability.md#low-level-functions).

[Performance](./performance.md) has all measured times.

## Spawn the App to Record Its Startup

- **Use `-f`** if the question is about the start of the app. If you attach to a running app, everything before that is lost.
- **Leave [`installEarly`](./hook-installation-timing.md#installearly-hook-before-targetready) off** (Android), unless a native hook misses calls that run before the app's own code.
- **Use [`--delay`](./hook-installation-timing.md#delayed-hook-installation)** if you don't need the start, and the hooks make it slow or the app checks for hooks only then.

[Hook Installation Timing](./hook-installation-timing.md) describes when frooky installs each hook, and what it can miss.

## Change Values Only on Purpose

[`set`](./set-values.md) replaces an argument or a return value, e.g. to see how the app reacts to it:

- **Record the calls without `set` first,** to see the real types and values.
- **Add an `argFilter` or a `callerFilter`** if only some calls should change.
- **Read the [Danger Zone](./set-values.md#danger-zone):** a wrong value can crash the app or change its data.

## Check the Result

1. **Validate the file** with [`frooky --validate`](./hook-files.md#validation-and-autocompletion), without a device.
2. **Run it with [`-w`](./cli.md#watch-mode) while you write it.** frooky then applies each change that you save, and the app keeps running.
3. **Look for hooks that are [`not found` or `waiting`](./cli.md#if-nothing-is-recorded).** Missing events only show that the app doesn't call a method if its hook was installed and no filter dropped the calls. An iPhone without a jailbreak has [more limits](./ios.md#missing-events).
4. **Read the events.** Each one should help to answer the question, and no relevant call should be missing.
5. **If the app is slow,** press `s` to see [which hook has the most calls](./cli.md#hook-statistics). If it freezes or crashes, see [what to do](./app-stability.md#if-the-app-is-slow-freezes-or-crashes).
6. **Run all hook files for the app together** once each of them works.
7. **Look at the [output file](./security.md#the-output-file) before you share it.** It can have keys, passwords and personal data of the app.
