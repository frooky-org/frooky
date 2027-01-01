# Performance

How long it takes to install a hook and to call a hooked function or method, and how many events frooky can record, measured on Android and iOS in January 2027.

> [!TIP]
> [Best Practices](./best-practices.md#keep-the-app-fast-and-stable) says how to keep the app fast, and how much time each rule saves.

<!-- TOC -->

- [Hook Installation](#hook-installation)
  - [Wildcards](#wildcards)
- [Hook Execution](#hook-execution)
  - [Dropped Calls](#dropped-calls)
- [Event Throughput](#event-throughput)

<!-- /TOC -->

These devices were measured. The charts show four of them, as the other two have similar times:

| Column                       | Device                                  | Processor                     |
| ---------------------------- | --------------------------------------- | ----------------------------- |
| API 35 x86_64, API 36 x86_64 | Android emulator with Android 15 and 16 | AMD Ryzen 9 7950X3D (desktop) |
| API 35 ARM64, API 36 ARM64   | Android emulator with Android 15 and 16 | Apple M1 Pro (MacBook)        |
| iPhone                       | iPhone 16 without a jailbreak           | Apple A18                     |
| iOS Simulator                | iOS Simulator                           | Apple M1 Pro (MacBook)        |

Compare the rows of a chart, not the devices, as they are different hardware. No real Android phone was measured: its times can differ from those of an emulator. The hooked apps are small test apps, and no other programs were in use. The versions were frooky at commit `fb019ec`, Frida 17.32.3 and QuickJS, the default runtime.

## Hook Installation

frooky installs its hooks when it starts, or when a library or class loads later. For each hook, it does this:

```mermaid
flowchart LR
    find["Find<br/>the function<br/>or method"] --> types["Look up<br/>the types of<br/>its values"] --> prepare["Prepare<br/>the hook"] --> install["Install<br/>the hook"]
```

frooky looks up each library, class and type only once, however many hooks need it. This is what it does in each step, and the function of Frida that it calls:

| Step                  | Native                                                                                                                                      | Java                                                                                         | Objective-C                                                                                                              | Swift (preview)                                                                                                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Find**              | Look up the library (`Process.findModuleByName()`), and each function in it (`findExportByName()`)                                          | Look up the class (`Java.use()`), and each method with the types of its values (`overloads`) | Look up the class (`ObjC.classes`), and each method with the types of its values (`types`)                               | Look up the type (`ApiResolver`). Read the names of all functions of its library once (`enumerateSymbols()`), search them for those of each type, and these for each method |
| **Look up the types** | Look up what the type of each value is, e.g. a number, a text or a pointer, and how to decode it. A type that was looked up before is known | The same. For an object, its class decides in the first call                                 | As in Java                                                                                                               | As in native hooks                                                                                                                                                          |
| **Prepare**           | Work out where each value is passed, compile filters and `set` values, and build the callbacks                                              | Compile filters and `set` values, and build the callbacks                                    | As in native hooks, and check the types for a replacement                                                                | Work out where each value is passed from Swift's metadata, and build the callbacks                                                                                          |
| **Install**           | Attach to each function (`Interceptor.attach()`)                                                                                            | Replace each method (`implementation = function ...`)                                        | Attach to each method (`Interceptor.attach()`), or replace it on an iPhone without a jailbreak (`class_replaceMethod()`) | Attach to each method (`Interceptor.attach()`)                                                                                                                              |

The charts show how long one run of frooky needs to hook 100 functions or methods: 10 in each of 10 libraries, classes or types. They are always the same 100, all of them public ones of Android and iOS.

Each hook has an exact name, and its library or class is already loaded. Some methods need more than one hook, so that frooky [records every call](./hook-declaration.md#general-rules): the notes below the charts say why. A native hook declares two parameters and a return value, and the others have the types of their methods. Each run starts the app again, as the first hooks in an app take longer than later ones. The start of frooky and the time in which a hook [waits](./hook-installation-timing.md) for its library or class aren't included.

`░` is the time of the rows above, `█` is what a row adds, and `▏` is less than half a block. Each chart has its own scale. The added times are medians of 5 runs, and `~0` means that a step takes less than 0.1 ms.

The **native** chart hooks e.g. `SSL_CTX_new` in `libssl.so`, `sqlite3_open` in `libsqlite.so` and `AAsset_read` in `libandroid.so` on Android, and `SecItemAdd` in `Security`, `CCCrypt` in `libcommonCrypto.dylib` and `sqlite3_open` in `libsqlite3.dylib` on iOS:

```text
Native hooks, █ ≈ 6.4 ms

                                API 35 x86_64                            API 36 ARM64
                                                       added     total                          added     total
prepare for exceptions ¹        █                               9.3 ms   ██                             12.9 ms
+ find 10 libraries             ░█                   +3.3 ms   12.6 ms   ░░█                  +5.2 ms   18.1 ms
+ find 100 functions            ░░█                  +8.4 ms   21.0 ms   ░░░██               +13.0 ms   31.1 ms
+ look up types of 300 values   ░░░█                 +4.6 ms   25.6 ms   ░░░░░█               +6.2 ms   37.3 ms
+ prepare 100 hooks (frooky)    ░░░░█                +5.5 ms   31.1 ms   ░░░░░░█              +7.4 ms   44.7 ms
+ install 100 hooks (Frida) ²   ░░░░░████████       +54.0 ms   85.1 ms   ░░░░░░░███████████  +71.1 ms  115.8 ms

                                jailed iPhone (gum-graft)                iOS Simulator
                                                       added     total                          added     total
prepare for exceptions ¹                                        0.0 ms   ▏                               0.8 ms
+ find 10 libraries             █                    +5.9 ms    5.9 ms   █                    +6.3 ms    7.1 ms
+ find 100 functions            ░█                   +8.8 ms   14.7 ms   ░██                 +12.1 ms   19.2 ms
+ look up types of 300 values   ░░█                  +4.4 ms   19.1 ms   ░░░█                 +5.3 ms   24.5 ms
+ prepare 100 hooks (frooky)    ░░░█                 +4.8 ms   23.9 ms   ░░░░█                +5.9 ms   30.4 ms
+ install 100 hooks (Frida) ²   ░░░░▏                +0.7 ms   24.6 ms   ░░░░░███            +22.3 ms   52.7 ms
```

<sub>¹ Done once, so that frooky records the exceptions that leave a hooked function. On Android, it compiles C code for this: without it, the app would end at such a C++ exception.</sub>

<sub>² On Android and in the iOS Simulator, Frida changes the machine code of each function. It can't do that on an iPhone without a jailbreak. There it redirects the calls that the app makes, which [`gum-graft`](./ios.md#frida-gadget-with-gum-graft) has prepared, and this is much faster. The same holds for Swift hooks.</sub>

The **Java** chart hooks e.g. `getStringExtra` in `android.content.Intent`, `getKey` in `java.security.KeyStore` and `insert` in `android.database.sqlite.SQLiteDatabase`:

```text
Java hooks, █ ≈ 7.3 ms

                                 API 35 x86_64                            API 36 ARM64
                                                        added     total                          added     total
find 10 classes                  █                               4.4 ms   █                               8.8 ms
+ find 100 methods               ░██                 +17.3 ms   21.7 ms   ░███                +22.9 ms   31.7 ms
+ look up types of 189 values    ░░░▏                 +2.2 ms   23.9 ms   ░░░░▏                +2.9 ms   34.6 ms
+ prepare first hook (frooky)    ░░░▏                 +0.1 ms   24.0 ms   ░░░░▏                +0.1 ms   34.7 ms
+ install first hook (Frida) ¹   ░░░██               +17.8 ms   41.8 ms   ░░░░████████        +60.4 ms   95.1 ms
+ prepare 101 hooks (frooky) ²   ░░░░░██             +14.9 ms   56.7 ms   ░░░░░░░░░░░░█        +9.1 ms  104.2 ms
+ install 101 hooks (Frida)      ░░░░░░░█████        +33.8 ms   90.5 ms   ░░░░░░░░░░░░░████   +28.0 ms  132.2 ms
```

<sub>¹ Only the first Java hook in an app takes this long. Frida then also hooks functions of Android's runtime, e.g. of its interpreter and its garbage collector. On ARM64, it also searches the whole code of the runtime (`libart.so`), which takes about half of this time. x86_64 doesn't need this search.</sub>

<sub>² With the first one, 102 hooks for the 100 methods: `putAll` of `Bundle` has two more overloads, which it [inherits](./hook-declaration.md#inherited-methods). For these two, frooky compiles the C code that [drops calls](#dropped-calls) of other objects. It does this once, which takes most of the time of this row on x86_64.</sub>

The **Objective-C** chart hooks e.g. `-setObject:forKey:` in `NSUserDefaults`, `-HTTPBody` in `NSURLRequest` and `-contentsAtPath:` in `NSFileManager`:

```text
Objective-C hooks, █ ≈ 15.7 ms

                                 jailed iPhone (swizzle)                  iOS Simulator
                                                        added     total                          added     total
search subclasses of NSURL ¹     █                              18.3 ms   █████                          72.6 ms
+ find 10 classes                ░██                 +37.9 ms   56.2 ms   ░░░░░▏               +0.6 ms   73.2 ms
+ find 100 methods               ░░░██               +31.8 ms   88.0 ms   ░░░░░███            +42.2 ms  115.4 ms
+ look up types of 261 values    ░░░░░▏               +5.7 ms   93.7 ms   ░░░░░░░░█            +8.1 ms  123.5 ms
+ prepare 156 hooks (frooky) ²   ░░░░░█              +12.5 ms  106.2 ms   ░░░░░░░░░█          +15.2 ms  138.7 ms
+ install 156 hooks (Frida) ³    ░░░░░░▏              +2.2 ms  108.4 ms   ░░░░░░░░░░████████ +133.1 ms  271.8 ms
```

<sub>¹ The first of the 10 classes is [abstract](./hook-declaration.md#interfaces-and-abstract-classes), and an app only gets objects of its private subclasses. On an iPhone without a jailbreak, frooky asks iOS for them, and again for each other abstract class. In the Simulator, C code reads all classes of iOS once.</sub>

<sub>² 156 hooks for the 100 methods, as frooky also hooks the private subclasses of `NSData`, `NSDate` and `NSFileHandle` that have their own version of a method.</sub>

<sub>³ Two ways to hook a method. On an iPhone without a jailbreak, frooky [swizzles](./under-the-hood/objc.md#swizzling) it: the method then points to frooky's function, and no code changes. In the Simulator, Frida changes the machine code of each method, which takes much longer. Swizzling is as fast in the Simulator, so the device isn't the reason.</sub>

The **Swift** chart hooks e.g. `init(fileURLWithPath:)` in `Foundation.URL`, `subdata(in:)` in `Foundation.Data` and `init(identifier:)` in `Foundation.Locale`:

```text
Swift (preview) hooks, █ ≈ 97.5 ms

                                   jailed iPhone (gum-graft)               iOS Simulator
                                                         added     total                         added     total
read all function names            ██                           226.6 ms   ████                         373.5 ms
+ search functions of 10 types ¹   ░░██              +207.3 ms  433.9 ms   ░░░░███████       +728.5 ms  1,102 ms
+ find 100 methods                 ░░░░█             +122.2 ms  556.1 ms   ░░░░░░░░░░░█      +136.0 ms  1,238 ms
+ look up types of 218 values      ░░░░░█             +76.0 ms  632.1 ms   ░░░░░░░░░░░░█     +102.0 ms  1,340 ms
+ prepare 118 hooks (frooky) ²     ░░░░░░██          +183.2 ms  815.3 ms   ░░░░░░░░░░░░░███  +248.0 ms  1,588 ms
+ install 118 hooks (Frida)        ░░░░░░░░▏           +4.6 ms  819.9 ms   ░░░░░░░░░░░░░░░░▏  +20.0 ms  1,608 ms
```

<sub>¹ Finding a type itself is quick. The time is for searching all function names for those of the type, and decoding each one that is found. The Simulator has more functions of `Foundation` to search and decode.</sub>

<sub>² 118 hooks for the 100 methods, as 18 of them can also be called through a [protocol](./hook-declaration.md#swift-protocols), e.g. `union(_:)` of `IndexSet`, which runs other code.</sub>

### Wildcards

The more names frooky has to compare, the longer a wildcard takes. A pattern for a function is compared with every function of the library, and a pattern for a library, class or type with everything that is loaded, in Java also with the app's own classes that aren't loaded yet. The times include the installation of all hooks that frooky finds, e.g. of 54 methods for `java.security.*`:

| Wildcard                                     | API 35 x86_64 (ms) | API 36 x86_64 (ms) | API 35 ARM64 (ms) | API 36 ARM64 (ms) | iPhone (ms) | iOS Simulator (ms) |
| -------------------------------------------- | -----------------: | -----------------: | ----------------: | ----------------: | ----------: | -----------------: |
| Native: `EVP_Digest*` in `libcrypto.so`      |                 28 |                 27 |                37 |                41 |           - |                  - |
| Native: `SSL_write` in `lib*.so`             |                 21 |                 21 |                29 |                30 |           - |                  - |
| Java: `toString` in `java.security.*`        |                282 |                266 |               460 |               431 |           - |                  - |
| Native: `CC_SHA*` in `libcommonCrypto.dylib` |                  - |                  - |                 - |                 - |           6 |                 13 |
| Native: `CC_SHA256` in `lib*.dylib`          |                  - |                  - |                 - |                 - |           8 |                 11 |
| Objective-C: `-description` in `NSURL*`      |                  - |                  - |                 - |                 - |         236 |                226 |
| Swift: `hash(into:)` in `Foundation.URL*`    |                  - |                  - |                 - |                 - |         392 |                701 |

<sub>The values are medians of 5 runs. `-` means that the case doesn't exist on this platform.</sub>

- **A Java class** is found quickly by its exact name. A wildcard in its name takes much longer, as frooky then reads the names of all classes, in a large app for up to about a second. It also reads those of a class loader that the app creates later, which delays the app by up to about 0.1 seconds.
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

A hook only takes the steps that it needs: without a filter, a stack trace, `out` arguments or `set`, these steps don't exist. A filter only saves the steps after it: for an `argFilter`, frooky decodes the argument with the filter first, and the others only if it matches. A `returnFilter` can only save the `out` arguments and the event.

Java hooks have another order: after the `callerFilter` and the `argFilter`, they record the stack trace, and decode the other arguments last. If C code can't check the `callerFilter` (see [Dropped Calls](#dropped-calls)), it comes after the `argFilter`.

The code of a hook runs in a JavaScript interpreter on the thread of the app. Only one thread at a time can run it, so other threads that call a hooked function wait.

A native hook only decodes what it declares, and what frooky [knows](./hook-declaration.md#known-functions) of the function if it leaves out `params` or `returns`. Java, Objective-C and Swift hooks always decode all arguments and the return value, so a real hook takes at least the time of the row with the return value. The benchmark switches their decoders off to show what each one takes.

The charts show how long a hooked call takes, measured in the app from just before the call until it returns. All rows of a chart call the test function above it with the same values. A test function only keeps the CPU busy for about 1 µs and returns, so that the hooks can be compared with a function that does some work. Only the hook changes: each row has everything of the rows above it, and one more feature.

Many calls in a row are measured. The first calls after a pause take longer, on the iPhone up to twice as long, and so does the first call on a new thread. Sending the event to the host isn't included, see [Event Throughput](#event-throughput).

`░` is the time of the rows above, `█` is what a row adds, and `▏` is less than half a block. Each chart has its own scale. The added times are medians of 5 runs, and `~0` means that a step takes less time than the runs differ.

The test function of the **native** chart:

```c
int receive_request(int number, const struct sockaddr *address, void *buffer);
```

The hook decodes `number` (an `int`), `address` (`10.0.2.16:443`), the returned `int`, and the 16 bytes of `buffer` before and after the call:

```text
Native hook, █ ≈ 5.0 µs

                               API 35 x86_64                             API 36 ARM64
                                                       added     total                           added     total
original function              ▏                                1.0 µs   ▏                                1.0 µs
+ call to hook (Frida) ¹       ▏                     +0.5 µs    1.5 µs   ▏                     +1.3 µs    2.3 µs
+ record the call (frooky) ²   █                     +3.3 µs    4.8 µs   █                     +5.0 µs    7.3 µs
+ int argument                 ░▏                    +2.3 µs    7.1 µs   ░█                    +3.4 µs   10.7 µs
+ struct sockaddr * argument   ░█                    +5.3 µs   12.4 µs   ░░██                  +9.5 µs   20.2 µs
+ int return value             ░░█                   +3.4 µs   15.8 µs   ░░░░█                 +6.2 µs   26.4 µs
+ inout buffer of 16 bytes     ░░░██                 +9.3 µs   25.1 µs   ░░░░░███             +17.1 µs   43.5 µs
+ nativeStackTrace ³           ░░░░░████            +21.7 µs   46.8 µs   ░░░░░░░░████         +22.5 µs   66.0 µs
+ javaStackTrace               ░░░░░░░░░███         +12.7 µs   59.5 µs   ░░░░░░░░░░░░███      +17.6 µs   83.6 µs
+ argFilter on the int         ░░░░░░░░░░░░▏         +1.9 µs   61.4 µs   ░░░░░░░░░░░░░░░█      +2.6 µs   86.2 µs
+ callerFilter ⁴               ░░░░░░░░░░░░█         +2.8 µs   64.2 µs   ░░░░░░░░░░░░░░░░        ~0 µs   86.2 µs
+ set on the int               ░░░░░░░░░░░░░█        +5.7 µs   69.9 µs   ░░░░░░░░░░░░░░░░██    +9.6 µs   95.8 µs

                               jailed iPhone (gum-graft)                 iOS Simulator
                                                       added     total                           added     total
original function              ▏                                1.0 µs   ▏                                1.0 µs
+ call to hook (Frida) ¹       ▏                     +0.3 µs    1.3 µs   ▏                     +0.5 µs    1.5 µs
+ record the call (frooky) ²   █                     +4.1 µs    5.4 µs   █                     +4.9 µs    6.4 µs
+ int argument                 ░▏                    +2.3 µs    7.7 µs   ░█                    +2.6 µs    9.0 µs
+ struct sockaddr * argument   ░█                    +6.1 µs   13.8 µs   ░░██                  +7.7 µs   16.7 µs
+ int return value             ░░█                   +4.8 µs   18.6 µs   ░░░░█                 +4.3 µs   21.0 µs
+ inout buffer of 16 bytes     ░░░██                +10.5 µs   29.1 µs   ░░░░░███             +14.6 µs   35.6 µs
+ nativeStackTrace ³           ░░░░░██               +7.7 µs   36.8 µs   ░░░░░░░░██            +8.6 µs   44.2 µs
+ argFilter on the int         ░░░░░░░▏              +0.7 µs   37.5 µs   ░░░░░░░░░░█           +3.0 µs   47.2 µs
+ callerFilter ⁴               ░░░░░░░▏              +1.1 µs   38.6 µs   ░░░░░░░░░░░█          +2.6 µs   49.8 µs
+ set on the int               ░░░░░░░██             +8.0 µs   46.6 µs   ░░░░░░░░░░░░██        +7.9 µs   57.7 µs
```

<sub>¹ From the call of the function into a hook that does nothing, and back. This is what Frida needs for each hooked call.</sub>

<sub>² frooky creates the event and puts it into its queue, without any values.</sub>

<sub>³ Takes much longer on the main thread of an Android app on ARM64, as frooky first has to find the end of its stack.</sub>

<sub>⁴ The filters in the charts match, so that every call is recorded. A call that they drop takes much less time, see [Dropped Calls](#dropped-calls).</sub>

The test function of the **Java** chart:

```kotlin
fun receive(number: Int, intent: Intent, buffer: ByteArray): Int
```

The hook decodes `number` (`42`), `intent` (its action `android.intent.action.VIEW`, without extras), the returned `int`, and the 16 bytes of `buffer` before and after the call:

```text
Java hook, █ ≈ 8.9 µs

                             API 35 x86_64                              API 36 ARM64
                                                      added     total                            added     total
original function            ▏                                 1.1 µs   ▏                                 1.1 µs
+ call to hook (Frida) ¹     ███                   +23.8 µs   24.9 µs   ████                  +39.8 µs   40.9 µs
+ record the call (frooky)   ░░░▏                   +2.2 µs   27.1 µs   ░░░░█                  +5.4 µs   46.3 µs
+ int argument               ░░░▏                   +2.7 µs   29.8 µs   ░░░░░█                 +7.0 µs   53.3 µs
+ Intent argument            ░░░████               +34.0 µs   63.8 µs   ░░░░░░█████           +44.8 µs   98.1 µs
+ int return value           ░░░░░░░▏               +2.3 µs   66.1 µs   ░░░░░░░░░░░█           +9.1 µs  107.2 µs
+ inout byte[] of 16 bytes   ░░░░░░░█              +13.0 µs   79.1 µs   ░░░░░░░░░░░░██        +20.7 µs  127.9 µs
+ javaStackTrace             ░░░░░░░░██            +19.0 µs   98.1 µs   ░░░░░░░░░░░░░░███     +22.4 µs  150.3 µs
+ argFilter on the int       ░░░░░░░░░░▏            +3.2 µs  101.3 µs   ░░░░░░░░░░░░░░░░░█     +4.8 µs  155.1 µs
+ callerFilter               ░░░░░░░░░░██          +15.7 µs  117.0 µs   ░░░░░░░░░░░░░░░░░░█   +13.2 µs  168.3 µs
+ set on the int             ░░░░░░░░░░░░█          +5.3 µs  122.3 µs   ░░░░░░░░░░░░░░░░░░░█   +6.3 µs  174.6 µs
```

<sub>¹ Frida replaces the method and wraps its arguments, which takes much longer than for a native function.</sub>

The test function of the **Objective-C** chart:

```objc
- (int)receive:(int)number request:(NSURLRequest *)request buffer:(void *)buffer;
```

The hook decodes `number` (`42`), `request` (`<NSURLRequest: 0x1074c4fe0> { URL: https://mas.owasp.org }`), the returned `int`, and the 16 bytes of `buffer` before and after the call:

```text
Objective-C hook, █ ≈ 3.5 µs

                             jailed iPhone (swizzle)                    iOS Simulator
                                                      added     total                            added     total
original function            ▏                                 1.1 µs   ▏                                 1.1 µs
+ call to hook (Frida)       ▏                      +1.0 µs    2.1 µs   ▏                      +0.5 µs    1.6 µs
+ record the call (frooky)   ███                   +11.3 µs   13.4 µs   ███                   +10.6 µs   12.2 µs
+ int argument               ░░░█                   +2.9 µs   16.3 µs   ░░░█                   +5.3 µs   17.5 µs
+ NSURLRequest argument      ░░░░██                 +6.4 µs   22.7 µs   ░░░░███                +9.2 µs   26.7 µs
+ int return value           ░░░░░░▏                +1.5 µs   24.2 µs   ░░░░░░░█               +2.4 µs   29.1 µs
+ inout buffer of 16 bytes   ░░░░░░███             +11.6 µs   35.8 µs   ░░░░░░░░████          +12.6 µs   41.7 µs
+ nativeStackTrace           ░░░░░░░░░███           +9.8 µs   45.6 µs   ░░░░░░░░░░░░████      +12.7 µs   54.4 µs
+ argFilter on the int       ░░░░░░░░░░░░█          +2.5 µs   48.1 µs   ░░░░░░░░░░░░░░░░█      +3.2 µs   57.6 µs
+ callerFilter               ░░░░░░░░░░░░░▏         +0.8 µs   48.9 µs   ░░░░░░░░░░░░░░░░░█     +2.0 µs   59.6 µs
+ set on the int             ░░░░░░░░░░░░░██        +8.5 µs   57.4 µs   ░░░░░░░░░░░░░░░░░░██   +8.5 µs   68.1 µs
```

The test function of the **Swift** chart:

```swift
static func receive(_ flag: Bool, _ text: String, _ ratio: Double) -> Double
```

The hook decodes `flag` (`true`), `text` (`"frooky"`), `ratio` (`1.5`) and the returned `Double` (`1.5`):

```text
Swift hook (preview), █ ≈ 2.1 µs

                               jailed iPhone (gum-graft)                 iOS Simulator
                                                       added     total                           added     total
original function              ▏                                1.0 µs   ▏                                1.0 µs
+ call to hook (Frida)         ▏                     +0.3 µs    1.3 µs   ▏                     +0.5 µs    1.5 µs
+ record the call (frooky) ¹   █████                +11.5 µs   12.8 µs   ███████              +14.0 µs   15.5 µs
+ Bool and Double arguments    ░░░░░███              +7.0 µs   19.8 µs   ░░░░░░░███            +6.1 µs   21.6 µs
+ String argument              ░░░░░░░░█             +2.2 µs   22.0 µs   ░░░░░░░░░░█           +3.2 µs   24.8 µs
+ Double return value          ░░░░░░░░░█            +1.9 µs   23.9 µs   ░░░░░░░░░░░█          +3.0 µs   27.8 µs
+ nativeStackTrace             ░░░░░░░░░░████        +8.8 µs   32.7 µs   ░░░░░░░░░░░░█████    +10.0 µs   37.8 µs
+ argFilter on the Bool        ░░░░░░░░░░░░░░█       +2.1 µs   34.8 µs   ░░░░░░░░░░░░░░░░░█    +2.8 µs   40.6 µs
+ callerFilter                 ░░░░░░░░░░░░░░░▏      +0.6 µs   35.4 µs   ░░░░░░░░░░░░░░░░░░      ~0 µs   40.6 µs
```

<sub>¹ This includes 4-6 µs to fetch the arguments and the return value from the registers. Methods that only take and return numbers, `Bool`, `String`, `Data`, arrays or optionals of these are the fastest.</sub>

### Dropped Calls

A filter that doesn't match drops the call, and frooky skips the remaining steps. The table compares this with a recorded call that decodes a short text. The hooks have no stack trace.

For example, the Java rows hook `equals()` of `android.graphics.Point`. The benchmark calls `ArrayList.indexOf()`, which calls `equals()` with a text of 16 characters each time. Each of these two hooks drops every call, and is measured on its own:

```yaml
hookCollections:
  - javaClass: android.graphics.Point
    hooks:
      # argFilter: the argument is another text.
      - method: equals
        params:
          - [java.lang.Object, { argFilter: { equals: y } }]
      # callerFilter: the caller is java.util.ArrayList.
      - method: equals
        settings:
          callerFilter: { startsWith: com.example. }
```

| One call                                              | API 35 x86_64 (µs) | API 36 x86_64 (µs) | API 35 ARM64 (µs) | API 36 ARM64 (µs) | iPhone (µs) | iOS Simulator (µs) |
| ----------------------------------------------------- | -----------------: | -----------------: | ----------------: | ----------------: | ----------: | -----------------: |
| Native: recorded                                      |                9.5 |               10.1 |              15.0 |              15.6 |        10.3 |               12.5 |
| Native: dropped by an `argFilter`                     |                4.7 |                4.6 |               7.4 |               7.2 |         4.4 |                5.7 |
| Native: dropped by a `callerFilter`                   |                0.2 |                0.2 |               0.3 |               0.3 |         0.8 |                0.2 |
| Java: recorded                                        |               45.2 |               45.0 |              73.4 |              72.7 |           - |                  - |
| Java: dropped by an `argFilter` ¹                     |               25.3 |               27.0 |              50.3 |              45.1 |           - |                  - |
| Java: dropped by a `callerFilter`                     |                3.1 |                3.2 |               2.8 |               3.1 |           - |                  - |
| Java: dropped by the class of the object ²            |                0.6 |                0.6 |               0.7 |               0.7 |           - |                  - |
| Objective-C: recorded                                 |                  - |                  - |                 - |                 - |        20.7 |               25.7 |
| Objective-C: dropped by an `argFilter`                |                  - |                  - |                 - |                 - |         8.1 |                8.9 |
| Objective-C: dropped by a `callerFilter`              |                  - |                  - |                 - |                 - |         3.0 |                0.2 |
| Objective-C: dropped by the class of the object ²     |                  - |                  - |                 - |                 - |         4.3 |                2.8 |
| Swift (preview): recorded                             |                  - |                  - |                 - |                 - |        21.7 |               23.7 |
| Swift (preview): dropped by an `argFilter`            |                  - |                  - |                 - |                 - |         8.8 |               10.6 |
| Swift (preview): dropped by a `callerFilter`          |                  - |                  - |                 - |                 - |         1.1 |                1.6 |
| Swift (preview): dropped by the class of the object ² |                  - |                  - |                 - |                 - |         1.7 |                2.5 |

<sub>The values are medians of 5 runs. `-` means that the case doesn't exist on this platform.</sub>

<sub>¹ More than half of this time is Frida's. It replaces a Java method with a JavaScript function: for every call, also a dropped one, it creates JavaScript objects for the object and its arguments, and calls the original method from JavaScript. The rest is frooky's, about half of it for decoding the argument that the filter compares. In the other languages, Frida only passes numbers and addresses to the hook, which takes about 1 µs.</sub>

<sub>² Only for an [inherited method](./hook-declaration.md#inherited-methods). Its code is in the superclass, so the hook also gets the calls on objects of other classes. The Java row hooks `equals()` of `java.util.TreeSet` and calls it on a `HashSet`: both inherit it from `AbstractSet`.</sub>

A `callerFilter` is the fastest filter, as C code of frooky checks it before the call gets into JavaScript. In a Java hook, this takes a bit longer, as Android's runtime has to capture the whole Java stack, while the other hooks only compare the address of the direct caller.

JavaScript checks the filter instead, which takes longer, in Swift hooks and on an iPhone without a jailbreak. The same holds for native and Objective-C hooks with `nativeStackTrace` or `set`, and if another hook on the same method or function has no `callerFilter`. In a Java hook, the filter then hardly saves time. The C code is compiled once, only if a hook has such a filter or, in Java, is on an [inherited method](./hook-declaration.md#inherited-methods), so installing the hooks then takes a bit longer.

In a Java hook, frooky checks the class of the object before every filter. C code does this too, and faster than for a `callerFilter`, as it doesn't need the stack. In Objective-C and Swift hooks, JavaScript checks it, after the `callerFilter`.

## Event Throughput

The thread of the app only puts the event into a queue. frooky's own thread takes it from there, writes it as text and sends it to the host, i.e. frooky on your computer, which writes it to `output.ndjson`.

The bandwidth is how much arrives in this file while the app calls a hook as often as it can. Each value shows 1,000 events per second / MB per second:

| Bandwidth                                  | API 35 x86_64 (1,000/s, MB/s) | API 36 x86_64 (1,000/s, MB/s) | API 35 ARM64 (1,000/s, MB/s) | API 36 ARM64 (1,000/s, MB/s) | iPhone (1,000/s, MB/s) | iOS Simulator (1,000/s, MB/s) |
| ------------------------------------------ | ----------------------------: | ----------------------------: | ---------------------------: | ---------------------------: | ---------------------: | ----------------------------: |
| Small events: an `int`                     |                   79.2 / 21.8 |                   79.9 / 22.1 |                  51.6 / 14.1 |                  51.1 / 14.0 |            78.4 / 20.8 |                   69.0 / 19.0 |
| Large events: a text of 1,000 characters   |                   18.8 / 23.9 |                   19.3 / 24.7 |                  12.4 / 15.9 |                  12.3 / 15.7 |            21.1 / 26.7 |                   16.6 / 21.1 |
| Small events from a busy target: 4 threads |                   72.9 / 20.1 |                   72.5 / 20.1 |                  37.4 / 10.3 |                  37.3 / 10.2 |            73.8 / 19.6 |                   54.6 / 15.1 |

<sub>The values are medians of 3 runs of 5 seconds each.</sub>

- **These are native hooks,** as they are the fastest and so produce the most events. Events are sent the same way in all languages.
- **No events were dropped** in any of these cases. If an app produces more events than frooky can send, it is slowed down, and then [events are dropped](./output.md#calls-without-an-event).
- **More threads don't record more events,** as only one thread at a time runs a hook's JavaScript.
- **The host is only the limit with `--print-events`.** On the desktop, frooky writes 2.4 million short events per second to `output.ndjson`, 200,000 with `--minimal`, 98,000 with `--format json`, and 38,000 with `--print-events` (the fastest of 3 runs).

To run the benchmarks yourself, see [Benchmarks](./develop.md#benchmarks).
