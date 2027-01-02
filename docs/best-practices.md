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
2. **Hook where the value is readable:** the call that has the plaintext, the key or the path as an argument, and not one below it that only sees bytes. Hook what the app calls itself: `fopen` calls `open` inside the C library, so a hook on `open` with a `callerFilter` for the app's library [doesn't record it](./event-filters.md#pitfalls).
3. **Hook public APIs,** so that the hook file works with every app that uses them. A class of the app, an `offset` or a filter for the app's package ties it to one app: say so in a comment.

Then use the simplest hook that answers the question:

```yaml
hookCollections:
  # 1. Only the name: every overload, and the known parameters of a native function
  - module: libssl.so
    hooks:
      - SSL_write

  # 2. With parameters: one overload, with names in the events
  - javaClass: android.content.SharedPreferences.Editor
    hooks:
      - method: putString
        params:
          - [java.lang.String, key]
          - [java.lang.String, value]

  # 3. With settings: the name of the constant and not its number
  - javaClass: android.webkit.WebSettings
    hooks:
      - method: setMixedContentMode
        params:
          - [int, mode, { decoder: { constant: { names: "MIXED_CONTENT_*" } } }]
```

## Copy the Official Declaration

- **Take names and types from the documentation or the header,** e.g. `const struct sockaddr *` and not `void *`, and don't guess: a wrong name isn't found, and a wrong C type gives a wrong value. For a [known C function](./known-functions.md), the name is enough. Declare `params` and `returns` of every other one, or frooky only records that it was called.
- **Hook the interface, the protocol or the abstract class, also if private classes implement it.** frooky [hooks each of them](./hook-declaration.md#interfaces-and-abstract-classes), e.g. for the interface `HostnameVerifier` in Java, and the protocol `NSURLSessionDelegate` and the abstract class `NSData` in Objective-C.
- **Add [`includeSubclasses: true`](./hook-declaration.md#includesubclasses) for a method that apps override,** e.g. `onReceivedSslError` of a `WebViewClient`. The code of `WebViewClient` doesn't run then, but the version of the app.
- **Prefer an Objective-C API to a Swift one** if both answer the question, as Swift hooks are a preview. An Objective-C hook on a Swift class isn't a replacement: it [misses the calls](./hook-declaration.md#swift-classes) that Swift code makes directly.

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

- **Write one file per question,** as several files can [run together](./cli.md#several-hook-files), with the collections in the order in which the app uses them, e.g. first the key generation, then `init`, then `doFinal`.
- **Describe the file in its [`metadata`](./hook-files.md#metadata):** an `id`, which names the file in each event, and a `description` of what the events show. A file that looks for a risk also has `tags`, `severity` and `references`, e.g. to the CWE.
- **Comment what the hook doesn't say itself:** the reason for a filter or a chosen overload, the signature of an overload whose parameters take many lines, and a `# Docs:` link to the documentation of a public API above its collection, so that a reader can check the declaration.
- **Write each setting once,** at the [highest level](./hook-files.md#settings-precedence) where it applies, and override it only for an exception.

**Format:**

- **One line per setting and per parameter.** Only the settings of a parameter and a single one that isn't nested are inline, e.g. `returns: { decoder: hex }`. Note that `params: [int, fd]` declares two parameters, of the types `int` and `fd`, and not an `int` with a name.
- **The long form for a parameter that is too long for one line,** e.g. with a long list. Its nested settings then have one line per key, and a long list one line per group of entries. Use it for all parameters of the hook, so that each `-` below `params` is one parameter:

  ```yaml
  javaClass: android.content.pm.PackageManager
  hooks:
    # One overload: getPackageInfo(String packageName, int flags)
    - method: getPackageInfo
      params:
        - type: java.lang.String
          name: packageName
        - type: int
          name: flags
          settings:
            decoder:
              bitmask:
                names:
                  [GET_META_DATA, GET_PERMISSIONS, GET_SIGNING_CERTIFICATES,
                   MATCH_SYSTEM_ONLY, MATCH_APEX, MATCH_DIRECT_BOOT_AWARE]
  ```

- **No list that starts inside another one** (`- - int`): its type, name and settings look like three parameters.
- **An empty line** between the top-level keys and between the hook collections, and no spaces inside square brackets: `[int, opmode]`.
- **Quotes only where YAML needs them:** `const char *` needs none, `"byte[]"`, `"*_MODE"`, `"-setObject:forKey:"` and a type with a comma, e.g. `"NSDictionary<NSString *, id> *"`, do.

## Make the Events Readable

- **Name the parameters,** as the events show the names.
- **Add a decoder only if you need it.** Run the hook without one first, as frooky [chooses one](./decoders/README.md#how-frooky-chooses-a-decoder) by the type.
- **Show numbers by their meaning,** with [`constant` or `bitmask`](./decoders/named-decoders.md#constant-and-bitmask-decode-named-constants). On iOS, the type of an enum of Apple's is enough, e.g. `[LAPolicy, policy]`.
- **Show only what matters:** of an object with [`fields`](./decoders/named-decoders.md#fields-choose-the-fields-to-decode), or with [`call`](./decoders/named-decoders.md#call-call-methods-of-an-object) for what its getters return, and of a buffer with a [`slice`](./decoders/settings.md#slice-decode-only-the-part-with-the-data). A buffer that the function fills also needs [`direction: out`](./decoders/settings.md#direction-declare-the-time-of-decoding).
- **Declare a type once in [`types`](./hook-files.md#types)** if several hooks get it, or if frooky doesn't know it, e.g. a [struct](./decoders/native.md#structs) of a native library.

## Record Only What You Need

Fewer events are easier to read, and each hooked call takes time.

### Filter Out Other Calls

- **Take the [filter](./event-filters.md) that fits the question:** `argFilter` for certain values, `returnFilter` for certain results, `callerFilter` for the calls of certain code. In a file with Java and native hooks, set the `callerFilter` per hook collection, as it [compares something else](./event-filters.md#filter-by-caller) in each of them.
- **End a package with a dot:** `startsWith: com.example.app.` only matches this package and its subpackages, but `startsWith: com.example.app` also matches `com.example.app2`.
- **Run once without the filter** and compare the events, as the output only has the [number of dropped calls](./output.md#session-end).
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

| Rule                                                                                                                                                                                                                              | Time per call                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Hook what the app calls rarely,** and one method instead of a pattern such as `"*"`                                                                                                                                             | A function of 1 µs takes 4.7-7.4 times as long with a simple native hook                                                                                                |
| **Hook the native function** and not the Java method for frequent calls, if both show the same                                                                                                                                    | 16-26 µs for a native hook that decodes two arguments and the return value, 66-110 µs for such a Java hook                                                              |
| **Filter native, Objective-C and Swift hooks by `callerFilter`,** without `nativeStackTrace`, which makes this filter slower                                                                                                      | 0.19-3 µs for a call that a `callerFilter` drops, 4.4-11 µs for an `argFilter`                                                                                          |
| **Filter Java hooks by `callerFilter` too.** It drops a call before Frida passes it to JavaScript, an `argFilter` only after that                                                                                                 | 2.8-3.2 µs for a Java call that a `callerFilter` drops, 25-50 µs for an `argFilter`                                                                                     |
| **Declare only the parameters that you look at** in native hooks                                                                                                                                                                  | 2.1-9.5 µs more for each parameter or return value                                                                                                                      |
| **Use `direction: inout` only for a buffer that the function changes**                                                                                                                                                            | 9.3-17 µs for a buffer of 16 bytes in native and Objective-C hooks, as frooky decodes it twice                                                                          |
| **Record [stack traces](./stack-traces.md) only to see where a call comes from:** on single hooks, with a filter and a low `maxStackFrames`. Native ones take longest on [Android's main thread](./performance.md#hook-execution) | 7.8-24 µs more with `nativeStackTrace`, 19-23 µs more with `javaStackTrace` in Java hooks, and more time later, as frooky reads the Java frames when it sends the event |
| **Lower [`maxLength` and `maxItems`](./decoders/settings.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values)** if the start of a large value is enough, or show only some of its `fields`                           | 0.61-0.96 ms for a Java list with 100 texts, 1.6-8.6 µs for a short text                                                                                                |

- **A `callerFilter` only saves this much** if every hook on the method or function has one, also those in other hook files.
- **Thousands of hooks,** e.g. of a pattern or of an interface such as `Runnable`, make an Android app start later, as it [waits for them](./hook-installation-timing.md#targetready).
- **A hook on a function such as `open`, `read` or `malloc`** can crash or freeze the app, see [Low-Level Functions](./app-stability.md#low-level-functions).

Each range in the table covers all devices that were measured, and the kinds of hooks that the rule is about. [Performance](./performance.md) describes the devices and has more times.

## Spawn the App to Record Its Startup

- **Use `-f`** if the question is about the start of the app. If you attach to a running app, everything before that is lost. Leave [`installEarly`](./hook-installation-timing.md#installearly-hook-before-targetready) off, unless a native hook misses calls before [`targetReady`](./hook-installation-timing.md#targetready).
- **Use [`--delay`](./hook-installation-timing.md#delayed-hook-installation)** if you don't need the start of the app, and the hooks make it slow or the app checks for hooks only while it starts.

[Hook Installation Timing](./hook-installation-timing.md) describes when frooky installs each hook, and what it can miss.

## Change Values Only on Purpose

[`set`](./set-values.md) replaces an argument or a return value, e.g. to see how the app reacts to it. Record the calls without it first, to see the real types and values, and add a filter if only some calls should change. Read the [Danger Zone](./set-values.md#danger-zone): a wrong value can crash the app or change its data.

## Check the Result

1. **Validate the file** with [`frooky --validate`](./hook-files.md#validation-and-autocompletion), without a device. Then run it with [`-w`](./cli.md#watch-mode) while you write it: frooky applies each change that you save, and the app keeps running.
2. **Look for hooks that are [`not found` or `waiting`](./cli.md#if-nothing-is-recorded).** Missing events mean that the app doesn't call the method, but only if its hook was installed and no filter dropped the calls. [Some calls](./output.md#calls-without-an-event) have no event even then, and an iPhone without a jailbreak has [more limits](./ios.md#missing-events).
3. **If the app is slow,** press `s` to see [which hook has the most calls](./cli.md#hook-statistics). If it freezes or crashes, see [what to do](./app-stability.md#if-the-app-is-slow-freezes-or-crashes).
4. **Run all hook files for the app together** once each of them works, except those that [set values](./cli.md#several-hook-files): they change what the others record.
5. **Look at the [output file](./security.md#the-output-file) before you share it.** It can have keys, passwords and personal data of the app.
