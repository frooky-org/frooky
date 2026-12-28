# Performance

How long it takes to install a hook and to call a hooked function or method, and how many events frooky can record, measured on Android and iOS in December 2026.

> [!TIP]
> [Best Practices](./best-practices.md#keep-the-app-fast-and-stable) says how to keep the app fast, and how much time each rule saves.

<!-- TOC -->

- [Hook Installation](#hook-installation)
  - [Wildcards](#wildcards)
- [Hook Execution](#hook-execution)
- [Event Throughput](#event-throughput)

<!-- /TOC -->

These devices were measured. The charts show four of them, as the other two have similar times:

| Column                       | Device                                  | Processor                     |
| ---------------------------- | --------------------------------------- | ----------------------------- |
| API 35 x86_64, API 36 x86_64 | Android Emulator with Android 15 and 16 | AMD Ryzen 9 7950X3D (desktop) |
| API 35 ARM64, API 36 ARM64   | Android Emulator with Android 15 and 16 | Apple M1 Pro (MacBook)        |
| iPhone                       | iPhone 16 without a jailbreak           | Apple A18                     |
| iOS Simulator                | iOS Simulator                           | Apple M1 Pro (MacBook)        |

- **Compare the rows of a chart, not the devices:** they are different hardware. No real Android phone was measured, whose times can differ from those of an emulator.
- **The hooked apps are small test apps**, and no other programs were in use.
- **Versions:** frooky at commit `9379a4d`, Frida 17.32.3 and QuickJS, the default runtime.

## Hook Installation

frooky installs its hooks when it starts, or when a library or class loads later. For each hook, it does this:

```mermaid
flowchart LR
    find["Find<br/>the function<br/>or method"] --> types["Look up<br/>the types of<br/>its values"] --> prepare["Prepare<br/>the hook"] --> install["Install<br/>the hook"]
```

frooky looks up each library, class and type only once, however many hooks need it. This is what it does in each step, and the function of Frida that it calls:

| Step                  | Native                                                                                                                                      | Java                                                                                         | Objective-C                                                                                                              | Swift (preview)                                                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| **Find**              | Look up the library (`Process.findModuleByName()`), and each function in it (`findExportByName()`)                                          | Look up the class (`Java.use()`), and each method with the types of its values (`overloads`) | Look up the class (`ObjC.classes`), and each method with the types of its values (`types`)                               | Look up the type (`ApiResolver`). Read the names of all functions of its library once (`enumerateSymbols()`), and search them for each method |
| **Look up the types** | Look up what the type of each value is, e.g. a number, a text or a pointer, and how to decode it. A type that was looked up before is known | The same. For an object, its class decides in the first call                                 | As in Java                                                                                                               | As in native hooks                                                                                                                            |
| **Prepare**           | Work out where each value is passed, compile filters and `set` values, and build the callbacks                                              | Compile filters and `set` values, and build the callbacks                                    | As in native hooks, and check the types for a replacement                                                                | Work out where each value is passed from Swift's metadata, and build the callbacks                                                            |
| **Install**           | Compile frooky's C code once (`CModule`, not on an iPhone), and attach to each function (`Interceptor.attach()`)                            | Replace each method (`implementation = function ...`)                                        | Attach to each method (`Interceptor.attach()`), or replace it on an iPhone without a jailbreak (`class_replaceMethod()`) | Attach to each method (`Interceptor.attach()`)                                                                                                |

The charts show how long one run of frooky needs to install 100 hooks: 10 in each of 10 libraries, classes or types. They are always the same 100, all of them public functions and methods of Android and iOS, for example:

| Hooks           | Examples                                                                                                                                 |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Native, Android | `SSL_CTX_new` in `libssl.so`, `sqlite3_open` in `libsqlite.so`, `AAsset_read` in `libandroid.so`                                         |
| Native, iOS     | `SecItemAdd` in `Security`, `CCCrypt` in `libcommonCrypto.dylib`, `sqlite3_open` in `libsqlite3.dylib`                                   |
| Java            | `getStringExtra` in `android.content.Intent`, `getKey` in `java.security.KeyStore`, `insert` in `android.database.sqlite.SQLiteDatabase` |
| Objective-C     | `-setObject:forKey:` in `NSUserDefaults`, `-HTTPBody` in `NSURLRequest`, `-contentsAtPath:` in `NSFileManager`                           |
| Swift (preview) | `init(fileURLWithPath:)` in `Foundation.URL`, `subdata(in:)` in `Foundation.Data`, `init(identifier:)` in `Foundation.Locale`            |

`░` is the time of the rows above, and `█` is what a row adds. Each chart has its own scale.

- **Each hook has an exact name,** and its library or class is already loaded. A native hook declares two parameters and a return value, and the others have the types of their methods.
- **On Android, each run is in a new app,** as the first native hooks in an app take about twice as long as later ones.
- **The start of frooky** and the time in which a hook [waits](./hook-installation-timing.md) for its library or class aren't included.

```text
Native hooks, █ ≈ 7.7 ms

                                API 35 x86_64          added     total   API 36 ARM64           added     total
compile frooky's C code         ██                             17.3 ms   ███                            20.1 ms
+ find 10 libraries             ░░▏                  +2.2 ms   19.5 ms   ░░░█                 +5.7 ms   25.8 ms
+ find 100 functions            ░░█                  +8.0 ms   27.5 ms   ░░░░█               +11.2 ms   37.0 ms
+ look up types of 300 values   ░░░█                 +4.4 ms   31.9 ms   ░░░░░█               +6.3 ms   43.3 ms
+ prepare 100 hooks (frooky)                               …         …   ░░░░░░█              +8.5 ms   51.8 ms
+ attach 100 hooks (Frida)                                 …         …   ░░░░░░░███████████  +86.1 ms  137.9 ms

                                iPhone                 added     total   iOS Simulator          added     total
compile frooky's C code                                              -   █                               7.1 ms
+ find 10 libraries             █                    +5.7 ms    5.7 ms   ░█                   +7.4 ms   14.5 ms
+ find 100 functions            ░█                   +8.2 ms   13.9 ms   ░░█                 +10.5 ms   25.0 ms
+ look up types of 300 values   ░░█                  +4.0 ms   17.9 ms   ░░░█                 +4.8 ms   29.8 ms
+ prepare 100 hooks (frooky)    ░░░█                 +4.6 ms   22.5 ms   ░░░░█                +5.7 ms   35.5 ms
+ attach 100 hooks (Frida)      ░░░░▏                +0.3 ms   22.8 ms   ░░░░░███            +21.8 ms   57.3 ms
```

<sub>The added times are medians of 5 runs.</sub>

```text
Java hooks, █ ≈ 7.0 ms

                                API 35 x86_64          added     total   API 36 ARM64           added     total
find 10 classes                 ▏                               2.7 ms   █                               3.8 ms
+ find 100 methods              ██                  +12.0 ms   14.7 ms   ░███                +20.2 ms   24.0 ms
+ look up types of 185 values   ░░▏                  +2.1 ms   16.8 ms   ░░░░▏                +3.1 ms   27.1 ms
+ prepare first hook (frooky)                              …         …   ░░░░▏                +2.5 ms   29.6 ms
+ install first hook (Frida)                               …         …   ░░░░█████████       +61.2 ms   90.8 ms
+ prepare 99 hooks (frooky)                                …         …   ░░░░░░░░░░░░░█       +6.4 ms   97.2 ms
+ install 99 hooks (Frida)                                 …         …   ░░░░░░░░░░░░░░████  +29.4 ms  126.6 ms
```

<sub>The added times are medians of 5 runs.</sub>

```text
Objective-C hooks, █ ≈ 3.7 ms

                                iPhone                 added     total   iOS Simulator          added     total
find 10 classes                 ▏                               0.7 ms   █                               2.1 ms
+ find 100 methods              ███                 +12.6 ms   13.3 ms   ░████               +16.5 ms   18.6 ms
+ look up types of 155 values   ░░░█                 +4.1 ms   17.4 ms   ░░░░░█               +5.0 ms   23.6 ms
+ prepare 100 hooks (frooky)    ░░░░██               +6.7 ms   24.1 ms   ░░░░░░███            +9.6 ms   33.2 ms
+ install 100 hooks (Frida)     ░░░░░░▏              +1.4 ms   25.5 ms   ░░░░░░░░░█████████  +33.3 ms   66.5 ms
```

<sub>The added times are medians of 5 runs.</sub>

```text
Swift (preview) hooks, █ ≈ 113.4 ms

                                  iPhone                added     total   iOS Simulator         added     total
find 10 types                     █                            135.6 ms   █████                        617.1 ms
+ read all function names         ░█                +122.8 ms  258.4 ms   ░░░░░██           +260.9 ms  878.0 ms
+ find 100 methods                ░░████            +407.9 ms  666.3 ms   ░░░░░░░██████     +710.0 ms  1,588 ms
+ look up types of 188 values     ░░░░░░█            +69.3 ms  735.6 ms   ░░░░░░░░░░░░░█     +87.0 ms  1,675 ms
+ work out 100 layouts (frooky)   ░░░░░░░██         +177.3 ms  912.9 ms   ░░░░░░░░░░░░░░██  +235.0 ms  1,910 ms
+ attach 100 hooks (Frida)        ░░░░░░░░░▏          +0.4 ms  913.3 ms   ░░░░░░░░░░░░░░░░▏  +18.0 ms  1,928 ms
```

<sub>The added times are medians of 5 runs.</sub>

- **frooky looks up each type only once:** the first value of a type takes 3.1-120 times as long as each later one.
- **Where Frida rewrites code in memory, most of the installation time is in Frida:** on Android and in the iOS Simulator, `Interceptor.attach()` or `implementation = function ...` takes much longer than preparing the hooks in frooky. On an iPhone without a jailbreak, Frida only updates pointers in writable memory (`gum-graft` or `class_replaceMethod()`).
- **In Swift, working out the call layouts takes most of the installation time:** frooky reads the layout of each value from Swift's metadata at runtime, before `Interceptor.attach()` attaches to the functions.
- **The first Java hook takes much longer than each later one,** although frooky installs all of them in the same way. With the first `implementation = function ...` in an app, Frida also hooks functions of Android's runtime, e.g. of its interpreter and its garbage collector.
- **Much of the time is for what happens only once,** however many hooks there are: compiling frooky's C code, the first Java hook and reading all function names. One hook alone takes 2-24 ms (native), 17-70 ms (Java), 1.5-4.7 ms (Objective-C) or 140-330 ms (Swift).
- **An iPhone without a jailbreak** can't run C code of frooky, so nothing is compiled there.

### Wildcards

A wildcard costs more the more names frooky has to compare. One in the name of a function is compared with every function of the library, and one in the library, class or type with everything that is loaded. The times include the installation of all hooks that frooky finds, e.g. of more than 60 methods for `java.security.*`:

| Wildcard                                     | API 35 x86_64 (ms) | API 36 x86_64 (ms) | API 35 ARM64 (ms) | API 36 ARM64 (ms) | iPhone (ms) | iOS Simulator (ms) |
| -------------------------------------------- | -----------------: | -----------------: | ----------------: | ----------------: | ----------: | -----------------: |
| Native: `EVP_Digest*` in `libcrypto.so`      |                 30 |                 31 |                48 |                54 |           - |                  - |
| Native: `SSL_write` in `lib*.so`             |                 25 |                 26 |                41 |                40 |           - |                  - |
| Java: `toString` in `java.security.*`        |                196 |                190 |               362 |               327 |           - |                  - |
| Native: `CC_SHA*` in `libcommonCrypto.dylib` |                  - |                  - |                 - |                 - |           5 |                 21 |
| Native: `CC_SHA256` in `lib*.dylib`          |                  - |                  - |                 - |                 - |           7 |                 16 |
| Objective-C: `-description` in `NSURL*`      |                  - |                  - |                 - |                 - |         104 |                137 |
| Swift: `hash(into:)` in `Foundation.URL*`    |                  - |                  - |                 - |                 - |         422 |                995 |

<sub>The values are medians of 5 runs. `-` means that the case doesn't exist on this platform.</sub>

- **Java hooks** are found quickly by their exact name. A wildcard in the class takes much longer, as frooky then reads the names of all classes.
- **With few hooks, starting frooky takes longer than installing them:** most of the time and the memory that it adds to an app are for the agent and the bridges to Java, Objective-C and Swift.

## Hook Execution

This happens on every call of a hooked method or function. The thread of the app waits for all steps but the last one:

```mermaid
flowchart TB
    subgraph before [Before the call]
        direction LR
        caller["callerFilter"] --> args["decode the<br/>arguments"] --> arg["argFilter"] --> stack["record the<br/>stack trace"] --> setArgs["set the<br/>arguments"]
    end
    subgraph after [After the call]
        direction LR
        result["decode the<br/>return value"] --> ret["returnFilter"] --> out["decode the<br/>out arguments"] --> setResult["set the<br/>return value"] --> queue["queue<br/>the event"]
    end
    before --> original(["original function"]) --> after
    after -.->|frooky's own thread| send["send the event"]
```

- **Only what the hook declares** takes time: without a filter, a stack trace, `out` arguments or `set`, these steps don't exist.
- **An `argFilter`** compares the decoded value. frooky decodes only the argument with the filter before it, and the others only if the filter matches.
- **A `returnFilter`** is checked after the call, so it only saves decoding the `out` arguments and the event.
- **Java hooks** check the `argFilter` first. Then they record the stack trace, check the `callerFilter` and decode the other arguments.

The charts show how long a hooked call takes, and how much each feature adds. All rows of a chart hook the same function or method and call it with the same values. Only the hook changes: each row has everything of the rows above it, and one more feature. Each run measures all rows one after the other, and "added" compares a row with the one above it in the same run.

- **`░` is the time of the rows above, and `█` is what a row adds.** The total is the sum of all added times. `~0` means that a step takes less time than the runs differ.
- **The time** is measured in the app, on a worker thread that calls the function, from just before the call until it returns. Sending the event to the host isn't included, see [Event Throughput](#event-throughput).
- **Not hooked:** the function or method itself. It keeps the CPU busy for about 1 µs, so that you can compare the hooks with a function that does some work. All other rows include this time.
- **Simple hook:** frooky only records the call: it creates the event and puts it into its queue, without any values. The time includes what Frida needs to intercept the call, which is most of it in a Java hook. [Its installation](#hook-installation) isn't included.
- **Decoders:** a native hook only decodes what it declares. **The hooks of the other languages always decode all arguments and the return value**, so a real one takes at least the time of the row with the return value. The benchmark switches their decoders off to show what each one takes. In Swift, the simple hook still includes 4-6 µs to fetch the arguments and the return value from the registers.
- **Values:** each row names the value that it adds. Other values take other times, from less than 1 µs for a number to several ms for a large list or map.
- **Filters:** they match, so that every call is recorded. A call that they drop costs less, see [Best Practices](./best-practices.md#keep-the-app-fast-and-stable).
- **Full speed:** many calls in a row are measured, with a processor that has reached its full speed. The first calls after a pause take longer, on the iPhone up to twice as long, and so does the first call on a new thread.

The native function takes an `int`, a `struct sockaddr *` and a buffer of 16 bytes, and returns an `int`. With `inout`, frooky decodes the buffer before and after the call:

```text
Native hook, █ ≈ 5.1 µs

                               API 35 x86_64           added     total   API 36 ARM64            added     total
Not hooked                     ▏                                1.1 µs   ▏                                1.0 µs
frooky: simple hook            █                     +4.5 µs    5.6 µs   █                     +6.6 µs    7.6 µs
+ int argument                 ░▏                    +2.3 µs    7.9 µs   ░█                    +4.0 µs   11.6 µs
+ struct sockaddr * argument   ░█                    +5.0 µs   12.9 µs   ░░██                  +8.8 µs   20.4 µs
+ int return value             ░░█                   +5.0 µs   17.9 µs   ░░░░█                 +7.6 µs   28.0 µs
+ inout buffer of 16 bytes     ░░░██                 +8.6 µs   26.5 µs   ░░░░░███             +13.6 µs   41.6 µs
+ nativeStackTrace             ░░░░░████            +22.4 µs   48.9 µs   ░░░░░░░░█████        +23.1 µs   64.7 µs
+ javaStackTrace               ░░░░░░░░░███         +13.3 µs   62.2 µs   ░░░░░░░░░░░░░███     +14.0 µs   78.7 µs
+ argFilter on the int         ░░░░░░░░░░░░█         +2.9 µs   65.1 µs   ░░░░░░░░░░░░░░░░█     +4.3 µs   83.0 µs
+ callerFilter                 ░░░░░░░░░░░░░▏        +2.4 µs   67.5 µs   ░░░░░░░░░░░░░░░░░█    +3.1 µs   86.1 µs
+ set on the int               ░░░░░░░░░░░░░█        +7.4 µs   74.9 µs   ░░░░░░░░░░░░░░░░░░█   +5.8 µs   91.9 µs

                               iPhone                  added     total   iOS Simulator           added     total
Not hooked                     ▏                                1.0 µs   ▏                                1.0 µs
frooky: simple hook            █                     +4.3 µs    5.3 µs   █                     +5.7 µs    6.7 µs
+ int argument                 ░▏                    +2.5 µs    7.8 µs   ░█                    +2.8 µs    9.5 µs
+ struct sockaddr * argument   ░█                    +6.3 µs   14.1 µs   ░░██                  +8.1 µs   17.6 µs
+ int return value             ░░█                   +5.2 µs   19.3 µs   ░░░░█                 +4.2 µs   21.8 µs
+ inout buffer of 16 bytes     ░░░██                +10.1 µs   29.4 µs   ░░░░░███             +14.0 µs   35.8 µs
+ nativeStackTrace             ░░░░░██               +8.4 µs   37.8 µs   ░░░░░░░░██            +9.7 µs   45.5 µs
+ argFilter on the int         ░░░░░░░▏              +2.2 µs   40.0 µs   ░░░░░░░░░░█           +3.0 µs   48.5 µs
+ callerFilter                 ░░░░░░░▏              +0.8 µs   40.8 µs   ░░░░░░░░░░░▏          +1.7 µs   50.2 µs
+ set on the int               ░░░░░░░██             +8.2 µs   49.0 µs   ░░░░░░░░░░░██        +10.7 µs   60.9 µs
```

<sub>The added times are medians of 5 runs.</sub>

The Java method takes an `int`, an `Intent` without extras and a `byte[]` of 16 bytes, and returns an `int`:

```text
Java hook, █ ≈ 8.3 µs

                             API 35 x86_64            added     total   API 36 ARM64             added     total
Not hooked                   ▏                                 1.2 µs   ▏                                 1.1 µs
frooky: simple hook          ███                   +28.6 µs   29.8 µs   █████                 +44.0 µs   45.1 µs
+ int argument               ░░░▏                   +2.9 µs   32.7 µs   ░░░░░█                 +5.7 µs   50.8 µs
+ Intent argument            ░░░████               +36.5 µs   69.2 µs   ░░░░░░█████           +42.2 µs   93.0 µs
+ int return value           ░░░░░░░▏               +0.9 µs   70.1 µs   ░░░░░░░░░░░▏           +4.1 µs   97.1 µs
+ inout byte[] of 16 bytes   ░░░░░░░██             +18.8 µs   88.9 µs   ░░░░░░░░░░░██         +19.2 µs  116.3 µs
+ javaStackTrace             ░░░░░░░░░███          +21.7 µs  110.6 µs   ░░░░░░░░░░░░░███      +22.9 µs  139.2 µs
+ argFilter on the int       ░░░░░░░░░░░░             ~0 µs  110.6 µs   ░░░░░░░░░░░░░░░░▏      +1.0 µs  140.2 µs
+ callerFilter               ░░░░░░░░░░░░██        +13.8 µs  124.4 µs   ░░░░░░░░░░░░░░░░██    +15.0 µs  155.2 µs
+ set on the int             ░░░░░░░░░░░░░░▏        +2.0 µs  126.4 µs   ░░░░░░░░░░░░░░░░░░█   +10.9 µs  166.1 µs
```

<sub>The added times are medians of 5 runs.</sub>

The Objective-C method takes an `int`, an `NSURLRequest` and a buffer of 16 bytes, and returns an `int`. frooky reads the `NSURLRequest` through its `-description`:

```text
Objective-C hook, █ ≈ 3.2 µs

                             iPhone                   added     total   iOS Simulator            added     total
Not hooked                   ▏                                 1.1 µs   ▏                                 1.1 µs
frooky: simple hook          ███                   +10.7 µs   11.8 µs   ███                   +10.4 µs   11.5 µs
+ int argument               ░░░█                   +2.4 µs   14.2 µs   ░░░█                   +4.7 µs   16.2 µs
+ NSURLRequest argument      ░░░░██                 +7.1 µs   21.3 µs   ░░░░███                +8.9 µs   25.1 µs
+ int return value           ░░░░░░█                +1.8 µs   23.1 µs   ░░░░░░░█               +1.8 µs   26.9 µs
+ inout buffer of 16 bytes   ░░░░░░░██              +7.4 µs   30.5 µs   ░░░░░░░░████          +11.8 µs   38.7 µs
+ nativeStackTrace           ░░░░░░░░░███          +10.0 µs   40.5 µs   ░░░░░░░░░░░░███       +11.0 µs   49.7 µs
+ argFilter on the int       ░░░░░░░░░░░░██         +5.1 µs   45.6 µs   ░░░░░░░░░░░░░░░█       +3.5 µs   53.2 µs
+ callerFilter               ░░░░░░░░░░░░░░           ~0 µs   45.6 µs   ░░░░░░░░░░░░░░░░▏      +1.4 µs   54.6 µs
+ set on the int             ░░░░░░░░░░░░░░███      +8.7 µs   54.3 µs   ░░░░░░░░░░░░░░░░███    +9.7 µs   64.3 µs
```

<sub>The added times are medians of 5 runs.</sub>

The Swift method takes a `Bool`, a `String` and a `Double`, and returns a `Double`:

```text
Swift hook (preview), █ ≈ 2.1 µs

                              iPhone                  added     total   iOS Simulator           added     total
Not hooked                    ▏                                1.0 µs   ▏                                1.0 µs
frooky: simple hook           █████                +11.5 µs   12.5 µs   ███████              +14.2 µs   15.2 µs
+ Bool and Double arguments   ░░░░░███              +6.5 µs   19.0 µs   ░░░░░░░███            +6.8 µs   22.0 µs
+ String argument             ░░░░░░░░█             +1.4 µs   20.4 µs   ░░░░░░░░░░█           +2.7 µs   24.7 µs
+ Double return value         ░░░░░░░░░█            +2.1 µs   22.5 µs   ░░░░░░░░░░░██         +3.4 µs   28.1 µs
+ nativeStackTrace            ░░░░░░░░░░████        +8.8 µs   31.3 µs   ░░░░░░░░░░░░░████     +9.0 µs   37.1 µs
+ argFilter on the Bool       ░░░░░░░░░░░░░░█       +1.2 µs   32.5 µs   ░░░░░░░░░░░░░░░░░█    +2.2 µs   39.3 µs
+ callerFilter                ░░░░░░░░░░░░░░░█      +1.1 µs   33.6 µs   ░░░░░░░░░░░░░░░░░░▏   +0.5 µs   39.8 µs
```

<sub>The added times are medians of 5 runs.</sub>

What takes the time:

- **JavaScript:** the code of a hook runs in an interpreter on the thread of the app. Only one thread at a time can run it, so other threads that call a hooked function wait.
- **A `callerFilter`** of native and Objective-C hooks runs as native code before that, so it is the cheapest way to drop a call. It only runs in JavaScript in Swift hooks, together with `nativeStackTrace`, and on an iPhone without a jailbreak.
- **Java hooks:** most of the time of a simple hook is Frida's, which replaces the method and wraps its arguments. A `callerFilter` reads the Java stack in every call.
- **Swift hooks:** methods that only take and return numbers, `Bool`, `String`, `Data`, arrays or optionals of these are the fastest.
- **`nativeStackTrace`** takes much longer on the main thread of an Android app on ARM64, as frooky first has to find the end of its stack.

## Event Throughput

The thread of the app only puts the event into a queue. frooky's own thread takes it from there, writes it as text and sends it to the host, which writes it to `output.ndjson`.

The bandwidth is how much arrives in this file while the app calls a hook as often as it can. Each value shows 1,000 events per second / MB per second:

| Bandwidth                                  | API 35 x86_64 (1,000/s, MB/s) | API 36 x86_64 (1,000/s, MB/s) | API 35 ARM64 (1,000/s, MB/s) | API 36 ARM64 (1,000/s, MB/s) | iPhone (1,000/s, MB/s) | iOS Simulator (1,000/s, MB/s) |
| ------------------------------------------ | ----------------------------: | ----------------------------: | ---------------------------: | ---------------------------: | ---------------------: | ----------------------------: |
| Small events: an `int`                     |                   75.3 / 20.8 |                   77.2 / 21.4 |                  50.8 / 13.9 |                  52.2 / 14.3 |            81.6 / 21.6 |                   68.7 / 18.9 |
| Large events: a text of 1,000 characters   |                   18.5 / 23.6 |                   18.6 / 23.8 |                  13.1 / 16.7 |                  12.4 / 15.9 |            21.1 / 26.7 |                   16.9 / 21.6 |
| Small events from a busy target: 4 threads |                   68.9 / 19.0 |                   69.0 / 19.1 |                  37.6 / 10.3 |                  36.8 / 10.1 |            72.0 / 19.1 |                   59.6 / 16.5 |

<sub>The values are medians of 3 runs of 5 seconds each.</sub>

- **These are native hooks**, as they are the fastest and so produce the most events. Events are sent the same way in all languages, but a Java hook takes longer per call and so produces fewer events, see the charts above.
- **No events were dropped** in any of these cases, on any device. If an app produces more events than frooky can send, it is slowed down, and then [events are dropped](./output.md#calls-without-an-event).
- **More threads don't record more events**, as only one thread at a time runs a hook's JavaScript.
- **The host isn't the limit.** On the desktop, frooky writes 2.5 million short events per second to `output.ndjson`, 200,000 with `--minimal`, 88,000 with `--format json`, and 38,000 with `--print-events` (the fastest of 3 runs).

To run the benchmarks yourself, see [Benchmarks](./develop.md#benchmarks).
