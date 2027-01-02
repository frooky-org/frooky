---
name: frooky
description: Use when writing, reviewing or fixing a frooky hook file (YAML) that records what an Android or iOS app does at runtime, e.g. "hook KeyStore usage", "trace calls to Cipher", "which files does the app open", "record what the app stores in NSUserDefaults", "hook SSL_write in libssl", or the hooks of a MASTG demo. Also when running frooky and reading its events. Covers Java/Kotlin, native (C/C++), Objective-C and Swift (preview) hooks, parameters, decoders, filters, stack traces, performance, and how to check the result.
---

# Write frooky hook files

## What frooky Is

frooky is a [Frida](https://frida.re/)-based dynamic analysis tool for Android and iOS apps. A YAML hook file declares which methods and functions to hook. frooky injects its agent into the app and writes every recorded call as one JSON event per line to `output.ndjson`. A hook file contains no code.

- **It records.** Use it to show which APIs an app calls, with which values, and from where.
- **It changes little.** A hook file can only [set](https://github.com/frooky-org/frooky/blob/main/docs/set-values.md) an argument or a return value to a fixed value. Everything else, e.g. bypassing root detection or certificate pinning, is a Frida script of the user, loaded with `-l`.
- **It needs** Python 3.12 or later (`uv tool install frooky` or `pip install frooky`) and an app that Frida can reach, see [run.md](./references/run.md).

## Workflow

1. **Write down the question** that the output must answer, e.g. "does the app encrypt with AES/ECB?".
2. **Look up the real signatures** in the platform's documentation: the class or module, and the method, selector or symbol.
3. **Write the smallest hook file** that records these calls, see the [skeleton](#skeleton) and the reference of the hook kind.
4. **Make the output readable and quiet:** names, decoders, `direction`, `slice`, filters.
5. **Validate (`frooky --validate hooks.yaml`), run and read the events**, see [run.md](./references/run.md). Fix hooks that are `not found` or `waiting`, missing calls, noise and slow hooks.

## Skeleton

```yaml
metadata:
  id: crypto-symmetric-encryption
  name: Symmetric encryption
  platform: Android
  description: Records the transformation, the mode, the key and the parameters of the Ciphers the app uses.

hookCollections:
  # Docs: https://developer.android.com/reference/javax/crypto/Cipher
  - javaClass: javax.crypto.Cipher
    hooks:
      - getInstance
      - method: init
        params:
          - [int, opmode, { decoder: { constant: { names: "*_MODE" } } }]
          - [java.security.Key, key]
      - method: init # `params` selects one overload. This one takes an IV, e.g. for AES/GCM
        params:
          - [int, opmode, { decoder: { constant: { names: "*_MODE" } } }]
          - [java.security.Key, key]
          - [java.security.spec.AlgorithmParameterSpec, params]
```

Only `hookCollections` is required. Each collection names a class, type or module by the key of its hook kind, and lists its `hooks`.

## What Differs Between Hook Kinds

|                         | Java (Android)                                             | Native (Android, iOS)                                                      | Objective-C                                  | Swift (preview)                               |
| ----------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------- | --------------------------------------------- |
| You name                | `javaClass` and a method, `$init` for a constructor        | `module` and a `symbol` or `offset`                                        | `objcClass` and a selector, with `-` or `+`  | `swiftType` and a method as in Swift's docs   |
| Types come from         | Reflection                                                 | The known-functions table, or your `params` and `returns`                  | The method's type encoding                   | The symbol                                    |
| `params`                | Selects one overload                                       | Declares what is decoded                                                   | Only names and settings                      | Selects the overloads with these types        |
| `callerFilter` matches  | `<class>.<method>` anywhere on the Java stack              | The module of the direct caller                                            | Same as native                               | Same as native                                |
| Stack traces            | `javaStackTrace`                                           | `nativeStackTrace`, on Android also `javaStackTrace`                       | `nativeStackTrace`                           | `nativeStackTrace`                            |
| Installed when spawning | Framework classes right away, app classes at `targetReady` | Android: at `targetReady`, or earlier with `installEarly`; iOS: right away | Right away, or shortly after the class loads | Right away, or shortly after the module loads |
| Reference               | [java.md](./references/java.md)                            | [native.md](./references/native.md)                                        | [objc.md](./references/objc.md)              | [swift.md](./references/swift.md)             |

`targetReady` is the point in the startup of a spawned Android app just before the app's own code runs. frooky rejects a setting that a hook kind doesn't have, e.g. `javaStackTrace` on an `objcClass`; in the `settings` of the file, it has no effect on these hooks. In a Swift hook, `slice` only works on pointers, and `set` only on numbers, `Bool` and `String`.

## Rules

### 1. Hook the Right Thing

1. **Start from the question, not the API.** Hook the fewest calls that answer it.
2. **Hook public APIs,** so that the file works with every app. A class of the app, an `offset` or a filter for the app's package ties it to one app: say so in a comment.
3. **Look up the exact signature upstream.** Never guess a class, overload, selector, symbol or type: a wrong one matches nothing.
4. **Hook where the value is readable.** Take the call that has the plaintext, the key or the path as an argument, not a lower one that only sees bytes.
5. **Pick the hook kind by the code that makes the call.**
   - A native hook doesn't see Java callers.
   - A Swift class that is `@objc` can also be hooked as Objective-C, which isn't a preview. That only records the calls through the Objective-C runtime, not those that Swift code makes directly.
6. **Hook the function the app calls.** libc's `fopen` calls `open` itself, and fortified builds call `__open_2`, so a hook on `open` with a `callerFilter` misses both.
7. **Know which calls a hook covers.** In Java and Swift, `params` narrows the hook to one overload, so check that you don't lose overloads you need. A hook records every call that runs the method of the named class, its own or the closest one that it inherits. A subclass that overrides the method isn't covered: for a method that apps override, e.g. `onReceivedSslError` of `WebViewClient`, set `includeSubclasses: true` on the collection. An interface, a protocol of Objective-C or Swift such as `NSURLSessionDelegate`, and an abstract class, also one of Apple such as `NSData`, stand for every class below them, so name the public type.
8. **Spawn with `-f` to record the startup. Only Android has a setting for it.**
   - **Android:** hooks wait for `targetReady`. That is early enough for most apps. `installEarly: true` installs native hooks before it, for a component factory or the startup of the runtime; give frequent libc functions a `callerFilter` then. Java hooks have no such setting.
   - **iOS:** there is no `targetReady`, and no `installEarly`. What is already loaded is hooked right away; Objective-C and Swift hooks on code that loads later can miss the first calls. The app is only suspended at its start on a jailbroken iPhone, or if its [Frida Gadget waits for frooky](https://github.com/frooky-org/frooky/blob/main/docs/ios.md#apps-that-wait-for-frooky).
9. **Use `set` only if the question needs a changed value.** Record the calls without it first, and add an `argFilter` or `callerFilter` if only some calls should change. A wrong value can crash the app.

### 2. Format for Readability

1. **One file per question.** Give it `metadata` with an `id`, `name`, `platform` and a `description` that says what the events show. The `id` names the file in every event (`hookFiles`), so several files can run together. A file is for one platform: frooky rejects one with hooks for Android and iOS. For a file that looks for one risk, add `tags`, `severity` and `references`.
2. **Order collections by the flow of the app.** For example key generation, then `init`, then `doFinal`.
3. **Link the documentation of each hooked API.** Put a `# Docs: <url>` comment above a collection that hooks a public API (Android, iOS, libc, OpenSSL), so a reader can check the signature. Link the method if the collection hooks only one, and the class otherwise. Declare the types exactly as there, also `const`, e.g. `const struct sockaddr *` and not `void *`: frooky decodes a value by its type. The app's own classes need none.
4. **Add the optional information that makes the output readable, above all parameter names.**
   - A name appears next to the value in the event, and `slice` refers to it.
   - In Swift, arguments are named by their labels. Only an unlabeled one (`_`) needs a name in `params`.
   - In native hooks, known functions such as `open` or `SSL_write` already have names.
   - In Objective-C, `params` only names the arguments, so no method is lost.
   - In Java, a name needs `params`, which selects one overload: write one hook per overload you need.
5. **Parameters and hooks have a compact and a verbose form with the same meaning.** Use the verbose one if you or your readers are new to frooky, and the compact one once you know it. Stay with one form within a file, except for a hook with a parameter that is too long for one line, e.g. with a long list: write all parameters of this hook in the verbose form, with one line per key and a long list broken by groups of entries, and its signature in a comment above.

   ```yaml
   - [int, fd, { decoder: fd }]                              # compact
   - { type: int, name: fd, settings: { decoder: fd } }      # verbose
   ```

6. **Set a setting once, at the highest level it applies to.** Override it lower only for the exception.
7. **Comment the why.** Say why a filter or a hook is there, not what the YAML already says.
8. **Format every file the same way.** Settings have one line per key, and only a single one that isn't nested is inline. Each parameter has its own line, with its settings inline if they fit. Never start a list inside another one (`- - int`), as one parameter then looks like several. An empty line separates the top-level keys and the collections.

### 3. All Relevant Events, No Noise

1. **Choose the filter by what you want.** Use `argFilter` for certain values (with `{ fields: { <name>: <condition> } }` to match specific fields of an object, map or struct), `returnFilter` for certain results, e.g. failed calls, `callerFilter` for the app's own code or one SDK, and a stack trace only to see where a call comes from.
2. **A `callerFilter` says where a call comes from:** in a Java hook a class or method anywhere on the Java stack, in the others the module of the direct caller. Set it per hook collection in a file with both. The others only see the direct caller, so a call that goes through a framework has that framework as its caller.
3. **End a package in a filter with a dot.** `startsWith: com.myapp` also matches `com.myapp2`.
4. **Filter as narrowly as the question, not narrower.** A dropped call has no event and is only counted (`Filtered` in the statistics), so run once without the filter and compare.
5. **Make values readable.**
   - `decoder: { constant: ... }` or `bitmask` for numbers with names.
   - `string` or `hex` for bytes.
   - `fields` for an object or a struct of which only some values matter, and `types` if several hooks get it.
   - `direction: out` for buffers the callee fills.
   - `slice` for buffers with a length parameter.
6. **Shorten large values.** Lower `maxLength`, `maxItems` and `maxDepth` when you only need the start of a value.
7. **Keep stack traces off by default.** Turn them on per hook, with a small `maxStackFrames`, and use the one your hook kind has (table above).

### 4. Performance

1. **Cost is the time per call times the number of calls.** Even the simplest native hook makes a function of 1 µs 5x to 7x slower, and a Java hook more than 20x, so hook one method instead of a pattern, and never hook `malloc` or `HashMap.put` without a filter.
2. **A filter also saves time, except a `returnFilter`.**
   - A `callerFilter` drops a call before anything is decoded, so it makes a frequent hook cheap, also in Java if all hooks of the method have one. Leave `nativeStackTrace` off there, as it makes this filter slower.
   - An `argFilter` saves less, most of all on Java hooks, where getting into the hook takes longer than all the rest.
3. **Stack traces are costly: a hook with one is up to 3x slower,** most of all a native hook on Android. Set them on the hook, not the file, and add a filter if the method is called often.
4. **Prefer the native function to the Java method for frequent calls** if both show the same: a Java hook is about 4x slower.
5. **Declare only the parameters you look at in native hooks.** Use `inout` only for buffers the function changes, as frooky decodes them twice.
6. **Treat low-level libc functions with care.** Give them a `callerFilter` on the app's modules, or an `argFilter` if the hook file is for any app, and no stack traces. On Android, `write` always needs the `callerFilter`, as Frida calls it too. Don't hook blocked functions such as `dlopen` or `String.$init`, see [native.md](./references/native.md) and [java.md](./references/java.md).

### 5. Check the Result

1. **Validate the file with `frooky --validate`, then run it,** with `-w` while you still change it: frooky applies each change that you save, and the app keeps running. `waiting` means the class or module isn't loaded, and `not found` means the method or symbol is wrong. Missing events only show that the app doesn't call a method if its hook was installed and no filter dropped the calls. Some calls have no event even then, e.g. `System.exit()`, which never returns.
2. **Test several hook files for the same app in one run**, not one by one: `frooky -U -f <package> hooks/*.yaml`. `hookFiles` in each event says which file recorded it, see [run.md](./references/run.md#several-hook-files-in-one-run).
3. **Read `output.ndjson`.** Every event should answer the question you started with, and no relevant call should be missing.
4. **Look at the hook statistics if the app is slow** (key `s`). They show which hook records or filters the most calls.
5. **Treat the output as secret.** It can have keys, passwords, tokens and personal data of the app, and so can a log with `-vv`. Look at it before you quote it or pass it on, e.g. in a report, an issue or a repository.

## Reference

Read the file of your hook kind before you write its hooks, and the others when you need them:

| File                                    | Content                                                                                               |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [java.md](./references/java.md)         | Java and Kotlin hooks on Android: classes, overloads, types, wildcards                                |
| [native.md](./references/native.md)     | Native hooks on Android and iOS: modules, known functions, C types, offsets                           |
| [objc.md](./references/objc.md)         | Objective-C hooks: selectors, class clusters, Swift classes                                           |
| [swift.md](./references/swift.md)       | Swift hooks (preview): type names, overloads, stripped apps                                           |
| [settings.md](./references/settings.md) | Forms of parameters and hooks, several hooks on one method, settings, decoders, filters, stack traces |
| [run.md](./references/run.md)           | Setups, the command line, validation, hooks that aren't found, the fields of an event                 |

The [documentation](https://github.com/frooky-org/frooky/blob/main/docs/README.md) has every detail, and the [examples](https://github.com/frooky-org/frooky/blob/main/docs/examples/README.md) one hook file per feature with the events it produces. Those that hook public APIs work with any app that uses them, the others only with frooky's target apps.
