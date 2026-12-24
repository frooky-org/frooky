# Additional Performance Measurements

What [Performance](../performance.md) doesn't show: where the time goes, the installation of hooks, each step of a hook measured on its own, startup, memory and stability. The columns of the tables are the [six devices](../performance.md) of that page. Compare the rows of a column, not the columns, as they are different hardware.

The small text below each table says what the values are: mostly the median of several runs, which is the middle value, so that a single slow run hardly changes it.

> [!NOTE]
> **Optional reading.** You don't need this page to use frooky, to write hook files or to read the output: the pages of the [documentation index](../README.md) have all you need for that.

<!-- TOC -->

- [Where the Time Goes](#where-the-time-goes)
- [Hook Installation](#hook-installation)
  - [Resolve](#resolve)
    - [Exact Names](#exact-names)
    - [Wildcards in Names](#wildcards-in-names)
  - [Install](#install)
- [Hook Execution](#hook-execution)
  - [Filter](#filter)
    - [Caller Filter](#caller-filter)
    - [Argument Filter](#argument-filter)
  - [Decode](#decode)
    - [Simple Values](#simple-values)
    - [Large Values](#large-values)
    - [Nested Values](#nested-values)
  - [Stack Trace](#stack-trace)
- [Start and Attach](#start-and-attach)
  - [Attach](#attach)
  - [Start an Android App](#start-an-android-app)
- [Memory](#memory)
- [Stability](#stability)
- [Test Environment](#test-environment)
- [Measure It Yourself](#measure-it-yourself)

<!-- /TOC -->

## Where the Time Goes

- **JavaScript:** a hook's code runs in an interpreter on the app's thread, and only one thread at a time, so other threads that call a hooked function wait. That's why a `callerFilter` in C is so much cheaper than one in JavaScript, which frooky uses on an iPhone without a jailbreak or with `nativeStackTrace`, see [Filter](#filter).
- **Number of modules in a `callerFilter`:** a filter that matches many modules, e.g. with a regular expression, compares the return address with more ranges. `not` alone makes no difference, see [Caller Filters](./README.md#caller-filters).
- **Values:** an integer is read from a register, while the time of a text grows with its length, see [Decode](#decode). Decoding a Java object other than a `String` reads its fields or calls its methods, whose own time comes on top.
- **Java hooks:** much of the time of a plain hook is Frida's, which replaces the method and wraps its arguments.
  - **With `javaStackTrace`,** the call only captures the Java stack. Reading its frames takes longer and grows with the depth of the stack, and happens when the event is sent, see [Stack Trace](#stack-trace).
  - **A `callerFilter`** looks up the methods by their addresses, and only reads the frames during the call for a method it doesn't know yet.
- **Native stack traces:** a frame takes much longer the first time its address shows up than afterwards, as its symbol is [cached](./README.md#caching). The benchmark measures the latter.
- **Swift hooks:** methods that only take and return integers, `Bool`, `Double`, `Float`, `String`, `Data`, arrays, or optionals of these are the fastest. All others go through the Swift bridge, which adds time to every call, and values that frooky decodes with its help take longer too, see [Swift Hooks](./swift.md#install-the-hook).
- **First call on a thread:** takes longer, see [Filter](#filter).
- **Sending the events** happens on Frida's JS thread, but it takes turns with the hooks, so it slows down an app that calls hooks non-stop. The measured times per call don't include it.

More threads don't record more events, as they share the JavaScript lock. How frooky keeps them from blocking each other is in [Sending Event Batches to the Host](./events.md#sending-event-batches-to-the-host).

## Hook Installation

This happens once per hook, when frooky starts or when a library loads:

```mermaid
flowchart LR
    setup["set up<br/>once"] --> type["find the library,<br/>class or type"] --> method["find the function<br/>or method"] --> decoders["plan the<br/>decoding"] --> hook["install<br/>the hook"]
```

The start of frooky and the connection aren't part of the times, and neither is the time in which a hook [waits](./README.md#hook-initialization) for a library, class or type.

### Resolve

How long it takes to find what a hook names. For a wildcard, that is all this section shows: installing the hooks it finds depends on their number, see [Install](#install).

#### Exact Names

How the time grows with the number of hooks, all declared by their exact names. Each Java, Objective-C and Swift hook belongs to another class or type; the native ones are spread over up to 10 libraries:

| Exact names                            | API 35 x86_64 (ms) | API 36 x86_64 (ms) | API 35 ARM64 (ms) | API 36 ARM64 (ms) | iPhone (ms) | iOS Simulator (ms) |
| -------------------------------------- | -----------------: | -----------------: | ----------------: | ----------------: | ----------: | -----------------: |
| 1 native function                      |                0.8 |                0.6 |               0.9 |               1.1 |         0.2 |                1.5 |
| 10 native functions of 10 libraries    |                1.6 |                2.3 |               2.7 |               2.7 |         1.1 |                2.7 |
| 100 native functions of 10 libraries   |                5.8 |                5.9 |               9.8 |               9.1 |         5.8 |                8.4 |
| 1 Java method                          |                0.5 |                0.5 |               0.6 |               0.6 |           - |                  - |
| 10 Java methods of 10 classes          |                2.6 |                2.8 |               3.6 |               3.5 |           - |                  - |
| 100 Java methods of 100 classes        |               15.4 |               15.3 |              24.9 |              24.9 |           - |                  - |
| 1 Objective-C method                   |                  - |                  - |                 - |                 - |        97.6 |               15.3 |
| 10 Objective-C methods of 10 classes   |                  - |                  - |                 - |                 - |       122.7 |               52.5 |
| 100 Objective-C methods of 100 classes |                  - |                  - |                 - |                 - |       263.7 |              274.5 |
| 1 Swift method (preview)               |                  - |                  - |                 - |                 - |       147.9 |              318.5 |
| 10 Swift methods of 10 types           |                  - |                  - |                 - |                 - |       400.7 |              933.3 |
| 100 Swift methods of 100 types         |                  - |                  - |                 - |                 - |      2102.5 |             3361.1 |

<sub>The values are medians of 7 runs. `-` means that the case doesn't exist on this platform.</sub>

#### Wildcards in Names

How long it takes to resolve a wildcard in one class or library. frooky compares it with the name of each method or function there, and the rows say how many there are. The number can differ between the devices:

| Wildcard in the name                                     | API 35 x86_64 (ms) | API 36 x86_64 (ms) | API 35 ARM64 (ms) | API 36 ARM64 (ms) | iPhone (ms) | iOS Simulator (ms) |
| -------------------------------------------------------- | -----------------: | -----------------: | ----------------: | ----------------: | ----------: | -----------------: |
| Native: `EVP_*` of `libcrypto.so`, 4,706-4,898 functions |                5.7 |                5.7 |               8.5 |               8.6 |           - |                  - |
| Native: `CC*` of `libcommonCrypto.dylib`, 243 functions  |                  - |                  - |                 - |                 - |         2.8 |                4.9 |
| Java: `*` of `android.content.Intent`, 186-210 methods   |               13.6 |               15.3 |              24.1 |              25.9 |           - |                  - |
| Objective-C: `-*` of `NSURL`, 1,439-1,447 methods        |                  - |                  - |                 - |                 - |       155.5 |               94.2 |
| Swift: `*` of `Foundation.URL`, 71-80 methods            |                  - |                  - |                 - |                 - |       149.1 |              316.0 |

<sub>The values are medians of 7 runs. `-` means that the case doesn't exist on this platform.</sub>

### Install

How long it takes to choose the decoders and to install the hook, until the function or method calls it. Together with [Resolve](#resolve), this is the time of the complete installation.

The time depends mostly on the kind of hook, not on the function or method. The first hook of each kind includes a one-time setup:

| Install the hook                   | API 35 x86_64 (ms) | API 36 x86_64 (ms) | API 35 ARM64 (ms) | API 36 ARM64 (ms) | iPhone (ms) | iOS Simulator (ms) |
| ---------------------------------- | -----------------: | -----------------: | ----------------: | ----------------: | ----------: | -----------------: |
| Native: first hook                 |               5.24 |               5.41 |              8.48 |              9.05 |        0.24 |               7.36 |
| Native: each further hook          |               0.15 |               0.15 |              0.24 |              0.23 |        0.04 |               0.49 |
| Java: first hook                   |              46.92 |              35.80 |            109.13 |             92.50 |           - |                  - |
| Java: each further hook            |               0.17 |               0.16 |              0.15 |              0.22 |           - |                  - |
| Objective-C: first hook            |                  - |                  - |                 - |                 - |        0.82 |               1.80 |
| Objective-C: each further hook     |                  - |                  - |                 - |                 - |        0.07 |               0.22 |
| Swift (preview): first hook        |                  - |                  - |                 - |                 - |       41.07 |              56.95 |
| Swift (preview): each further hook |                  - |                  - |                 - |                 - |        6.32 |               8.18 |

<sub>The values are medians of 7 runs. `-` means that the case doesn't exist on this platform.</sub>

Each further hook is the average of 99 hooks with exact names.

## Hook Execution

[Hook Execution](../performance.md#hook-execution) shows the steps of a call and their order. [Filter](#filter) covers both filters, and [Decode](#decode) the steps before and after the call. How long `set` takes is only shown in the charts there.

The times of decoding and of stack traces are of this step alone, repeated many times within a call. In a normal call, a step can take longer, e.g. `nativeStackTrace`, so the steps don't add up to the times in [Hook Execution](../performance.md#hook-execution).

### Filter

What a [filter](../filters-and-stack-traces.md) costs. Each table compares the same hooked function or method three times:

- **No filter:** every call is recorded.
- **Recorded:** the filter matches, so the call is recorded too.
- **Dropped:** the filter doesn't match, so the call has no event. It still takes longer than without a hook, where 100 calls take at most 1.6 µs.

Each value shows the time of 1 / 10 / 100 calls on a new thread. The first call on a thread takes longest, so 10 calls take less than 10 times as long as one. The hook has one parameter: a `String` in Java, an integer in the others.

#### Caller Filter

A `callerFilter` compares who calls:

| `callerFilter`, 1 / 10 / 100 calls |    API 35 x86_64 (µs) |    API 36 x86_64 (µs) |      API 35 ARM64 (µs) |      API 36 ARM64 (µs) |           iPhone (µs) |    iOS Simulator (µs) |
| ---------------------------------- | --------------------: | --------------------: | ---------------------: | ---------------------: | --------------------: | --------------------: |
| Native: no filter                  | 10.6 /  61.5 /  540.3 | 13.4 /  62.8 /  539.5 |  15.0 /  76.9 /  742.1 |  15.5 /  82.5 /  722.4 |  8.3 /  48.8 /  497.0 |  9.6 /  62.4 /  581.7 |
| Native: recorded                   | 16.7 /  79.1 /  677.3 | 14.6 /  74.1 /  704.0 |  18.4 /  98.5 /  896.0 |  18.4 / 103.9 /  915.9 |  9.1 /  56.9 /  627.5 | 12.3 /  79.6 /  759.8 |
| Native: dropped                    |  0.5 /   2.3 /   19.4 |  0.5 /   2.5 /   19.2 |   0.9 /   3.5 /   27.9 |   0.8 /   3.2 /   26.2 |  2.7 /   9.2 /   80.8 |  0.7 /   2.2 /   19.2 |
| Objective-C: no filter             |                     - |                     - |                      - |                      - | 15.5 / 104.1 / 1000.4 | 22.6 / 143.0 / 1311.5 |
| Objective-C: recorded              |                     - |                     - |                      - |                      - | 16.0 / 110.1 / 1019.0 | 24.6 / 169.2 / 1570.4 |
| Objective-C: dropped               |                     - |                     - |                      - |                      - |  3.7 /  26.0 /  213.5 |  0.5 /   2.3 /   20.2 |
| Swift: no filter                   |                     - |                     - |                      - |                      - | 15.4 / 108.9 / 1034.6 | 19.4 / 133.5 / 1274.0 |
| Swift: recorded                    |                     - |                     - |                      - |                      - | 17.4 / 111.6 / 1156.9 | 19.4 / 138.8 / 1325.7 |
| Swift: dropped                     |                     - |                     - |                      - |                      - |  2.2 /  10.8 /   99.6 |  2.4 /  16.0 /  144.9 |
| Java: no filter                    | 57.9 / 410.5 / 3567.1 | 62.3 / 437.9 / 3647.0 |  70.5 / 548.6 / 5391.5 |  71.4 / 549.7 / 5319.4 |                     - |                     - |
| Java: recorded                     | 92.0 / 769.5 / 5816.8 | 89.1 / 767.1 / 6057.5 | 108.2 / 845.8 / 8484.3 | 112.9 / 920.3 / 8547.1 |                     - |                     - |
| Java: dropped                      | 75.8 / 467.8 / 4000.5 | 73.9 / 491.7 / 4240.1 |  94.2 / 647.7 / 6282.8 |  84.4 / 633.0 / 6309.1 |                     - |                     - |

<sub>The values are medians of 90 runs. `-` means that the case doesn't exist on this platform.</sub>

- **Native and Objective-C hooks:** the cheapest filter. It runs as native code, before any JavaScript.
- **On an iPhone without a jailbreak**, and in Swift hooks, it runs in JavaScript, but still takes less time than an `argFilter`.
- **Java hooks:** it has to read the Java stack. A call that it drops takes even slightly longer than a recorded one without a filter, so it saves events, not time.

#### Argument Filter

An `argFilter` compares the value of a parameter, so frooky has to decode this value first:

| `argFilter`, 1 / 10 / 100 calls |    API 35 x86_64 (µs) |    API 36 x86_64 (µs) |     API 35 ARM64 (µs) |     API 36 ARM64 (µs) |           iPhone (µs) |    iOS Simulator (µs) |
| ------------------------------- | --------------------: | --------------------: | --------------------: | --------------------: | --------------------: | --------------------: |
| Native: no filter               | 10.6 /  61.5 /  540.3 | 13.4 /  62.8 /  539.5 | 15.0 /  76.9 /  742.1 | 15.5 /  82.5 /  722.4 |  8.3 /  48.8 /  497.0 |  9.6 /  62.4 /  581.7 |
| Native: recorded                | 15.1 /  75.0 /  636.5 | 14.5 /  72.3 /  619.7 | 16.3 /  90.1 /  815.4 | 17.1 /  90.8 /  832.0 | 10.0 /  59.2 /  564.5 | 11.4 /  74.7 /  729.2 |
| Native: dropped                 | 10.3 /  49.1 /  429.8 |  9.8 /  48.2 /  437.8 | 13.1 /  67.5 /  701.5 | 12.6 /  66.5 /  685.5 |  7.6 /  41.3 /  374.2 |  9.0 /  53.7 /  497.9 |
| Objective-C: no filter          |                     - |                     - |                     - |                     - | 15.5 / 104.1 / 1000.4 | 22.6 / 143.0 / 1311.5 |
| Objective-C: recorded           |                     - |                     - |                     - |                     - | 16.3 / 117.1 / 1189.5 | 22.7 / 153.5 / 1398.9 |
| Objective-C: dropped            |                     - |                     - |                     - |                     - | 11.0 /  71.6 /  636.9 | 15.4 /  84.6 /  761.8 |
| Swift: no filter                |                     - |                     - |                     - |                     - | 15.4 / 108.9 / 1034.6 | 19.4 / 133.5 / 1274.0 |
| Swift: recorded                 |                     - |                     - |                     - |                     - | 17.8 / 115.6 / 1216.0 | 20.0 / 145.1 / 1384.1 |
| Swift: dropped                  |                     - |                     - |                     - |                     - | 11.7 /  74.0 /  738.9 | 13.6 /  89.2 /  835.5 |
| Java: no filter                 | 57.9 / 410.5 / 3567.1 | 62.3 / 437.9 / 3647.0 | 70.5 / 548.6 / 5391.5 | 71.4 / 549.7 / 5319.4 |                     - |                     - |
| Java: recorded                  | 60.4 / 458.1 / 3650.0 | 90.0 / 506.3 / 3758.9 | 78.3 / 569.4 / 5528.5 | 77.1 / 562.9 / 5418.4 |                     - |                     - |
| Java: dropped                   | 44.9 / 308.0 / 2723.9 | 46.9 / 316.5 / 2739.3 | 58.8 / 429.2 / 4102.4 | 60.9 / 430.0 / 4086.0 |                     - |                     - |

<sub>The values are medians of 90 runs. `-` means that the case doesn't exist on this platform.</sub>

- **Java hooks:** the cheapest filter. With `javaStackTrace`, it also saves the stack trace of the calls it drops.

### Decode

How long it takes to read one value and turn it into what the event shows. A return value uses the same decoders as an argument, so it takes the same time.

#### Simple Values

Numbers and short texts. The Java texts on this page are passed as an `Object`: for a parameter of the type `String`, Frida already reads the text for the hook.

| Simple value                                | API 35 x86_64 (µs) | API 36 x86_64 (µs) | API 35 ARM64 (µs) | API 36 ARM64 (µs) | iPhone (µs) | iOS Simulator (µs) |
| ------------------------------------------- | -----------------: | -----------------: | ----------------: | ----------------: | ----------: | -----------------: |
| Native: an `int`                            |               0.50 |               0.53 |              0.75 |              0.74 |        0.49 |               0.64 |
| Native: a `char *` of 16 characters         |               3.65 |               3.77 |              5.27 |              5.27 |        3.55 |               4.67 |
| Java: an `int`                              |               0.55 |               0.52 |              0.79 |              0.79 |           - |                  - |
| Java: a `String` of 16 characters           |               4.59 |               4.53 |              6.85 |              6.83 |           - |                  - |
| Objective-C: an `int`                       |                  - |                  - |                 - |                 - |        1.03 |               1.25 |
| Objective-C: an `NSString` of 16 characters |                  - |                  - |                 - |                 - |        2.87 |               3.58 |
| Swift: an `Int`                             |                  - |                  - |                 - |                 - |        0.77 |               0.93 |
| Swift: a `String` of 16 characters          |                  - |                  - |                 - |                 - |        3.08 |               3.67 |

<sub>The values are medians of 9 runs. `-` means that the case doesn't exist on this platform.</sub>

#### Large Values

How the time grows with the size, for texts and for lists. The largest values here are as large as the default [limits](../decoders.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values): 1,000 characters and 100 elements.

| Text of 10 / 100 / 1,000 characters | API 35 x86_64 (µs) | API 36 x86_64 (µs) | API 35 ARM64 (µs) | API 36 ARM64 (µs) |      iPhone (µs) | iOS Simulator (µs) |
| ----------------------------------- | -----------------: | -----------------: | ----------------: | ----------------: | ---------------: | -----------------: |
| Native: a `char *`                  |   3.6 / 5.7 / 26.0 |   3.5 / 5.5 / 25.1 |  5.1 / 7.9 / 33.6 |  5.1 / 7.8 / 33.6 | 3.4 / 7.0 / 23.1 |   4.5 / 7.2 / 35.3 |
| Java: a `String`                    |   4.5 / 4.9 /  9.6 |   4.5 / 5.0 / 10.0 |  6.7 / 7.3 / 11.4 |  6.7 / 7.2 / 11.4 |                - |                  - |
| Objective-C: an `NSString`          |                  - |                  - |                 - |                 - | 2.8 / 2.9 /  3.2 |   3.6 / 3.6 /  4.2 |
| Swift: a `String`                   |                  - |                  - |                 - |                 - | 3.1 / 3.8 / 12.0 |   3.6 / 4.7 / 16.3 |

<sub>The values are medians of 9 runs. `-` means that the case doesn't exist on this platform.</sub>

| List of 1 / 10 / 100 short texts   |  API 35 x86_64 (µs) |  API 36 x86_64 (µs) |     API 35 ARM64 (µs) |     API 36 ARM64 (µs) |        iPhone (µs) | iOS Simulator (µs) |
| ---------------------------------- | ------------------: | ------------------: | --------------------: | --------------------: | -----------------: | -----------------: |
| Native: a `char **` with a `slice` |  4.6 / 33.6 / 321.4 |  4.8 / 33.6 / 309.6 |  6.8 /  50.6 /  469.8 |  6.8 /  49.5 /  471.9 | 4.8 / 32.4 / 309.6 | 5.8 / 40.9 / 391.6 |
| Java: an `ArrayList`               | 23.5 / 94.1 / 791.2 | 24.8 / 94.7 / 809.9 | 36.1 / 149.7 / 1250.3 | 37.5 / 145.6 / 1212.9 |                  - |                  - |
| Objective-C: an `NSArray`          |                   - |                   - |                     - |                     - | 5.5 / 32.2 / 300.1 | 7.3 / 43.1 / 402.5 |
| Swift: a `[String]`                |                   - |                   - |                     - |                     - | 3.6 / 15.5 / 136.4 | 4.4 / 18.7 / 160.5 |

<sub>The values are medians of 9 runs. `-` means that the case doesn't exist on this platform.</sub>

#### Nested Values

Lists in lists. With 10 elements per level, 1 / 2 / 3 levels hold 10 / 100 / 1,000 short texts. With 1 element per level, the lists go down to the default `maxDepth` of 10. C has no lists of lists:

| Nested lists                                                    | API 35 x86_64 (µs) | API 36 x86_64 (µs) |  API 35 ARM64 (µs) |  API 36 ARM64 (µs) |     iPhone (µs) | iOS Simulator (µs) |
| --------------------------------------------------------------- | -----------------: | -----------------: | -----------------: | -----------------: | --------------: | -----------------: |
| Java: `ArrayList`, 10 elements per level, 1 / 2 / 3 levels      |  94 / 1041 / 10304 |  95 / 1100 / 10696 | 150 / 1659 / 16522 | 146 / 1658 / 16696 |               - |                  - |
| Java: `ArrayList`, 1 element per level, 1 / 5 / 10 levels       |  23 /  148 /   298 |  25 /  151 /   305 |  36 /  239 /   489 |  37 /  233 /   472 |               - |                  - |
| Objective-C: `NSArray`, 10 elements per level, 1 / 2 / 3 levels |                  - |                  - |                  - |                  - | 32 / 324 / 3358 |    43 / 439 / 4408 |
| Objective-C: `NSArray`, 1 element per level, 1 / 5 / 10 levels  |                  - |                  - |                  - |                  - |  6 /  16 /   30 |     7 /  21 /   39 |
| Swift: `[String]`, 10 elements per level, 1 / 2 / 3 levels      |                  - |                  - |                  - |                  - | 15 / 188 / 1689 |    19 / 230 / 2306 |

<sub>The values are medians of 9 runs. `-` means that the case doesn't exist on this platform.</sub>

### Stack Trace

How long it takes to record the [stack trace](../filters-and-stack-traces.md#stack-traces) with 5 / 16 frames. 5 is the default of `maxStackFrames`, and 16 the most that Frida records of a native stack. The call comes from a deep stack, so that there are enough frames:

| Stack trace with 5 / 16 frames                            | API 35 x86_64 (µs) | API 36 x86_64 (µs) | API 35 ARM64 (µs) | API 36 ARM64 (µs) | iPhone (µs) | iOS Simulator (µs) |
| --------------------------------------------------------- | -----------------: | -----------------: | ----------------: | ----------------: | ----------: | -----------------: |
| Native: `nativeStackTrace`                                |        11.7 / 19.3 |        11.0 / 17.5 |     11.5 /   31.3 |     12.0 /   34.0 |   3.3 / 7.4 |          4.1 / 9.2 |
| Native: `nativeStackTrace`, main thread of an Android app |        11.5 / 19.6 |        10.9 / 17.5 |   1094.2 / 1108.3 |   1162.7 / 1188.7 |           - |                  - |
| Java: `javaStackTrace`                                    |        15.8 / 17.1 |        16.3 / 16.3 |     27.0 /   29.0 |     30.2 /   28.9 |           - |                  - |
| Objective-C: `nativeStackTrace`                           |                  - |                  - |                 - |                 - |   9.0 / 9.5 |          4.1 / 9.1 |
| Swift: `nativeStackTrace`                                 |                  - |                  - |                 - |                 - |   3.4 / 7.8 |          4.1 / 9.3 |

<sub>The values are medians of 9 runs. `-` means that the case doesn't exist on this platform.</sub>

- **On the main thread of an Android app on ARM64**, a native hook needs much longer for `nativeStackTrace` than on any other thread. Combine it with a `callerFilter` or `argFilter` if the app calls the function often.
- **On an iPhone without a jailbreak**, an Objective-C hook only gets 3 to 5 frames, whatever `maxStackFrames` says: Frida's own frames take the rest of the 16.
- **With `javaStackTrace`**, the call only captures the stack: its frames are read when the event is sent.

## Start and Attach

### Attach

The time from running `frooky` until all hooks are ready, which includes the start of Python, the connection and loading the agent:

| Attach to a running app      | API 35 x86_64 (ms) | API 36 x86_64 (ms) | API 35 ARM64 (ms) | API 36 ARM64 (ms) | iPhone (ms) | iOS Simulator (ms) |
| ---------------------------- | -----------------: | -----------------: | ----------------: | ----------------: | ----------: | -----------------: |
| 1 Java method                |                671 |                665 |               948 |              1056 |           - |                  - |
| `javax.crypto.*` and `EVP_*` |                760 |                778 |              1129 |              1198 |           - |                  - |
| 1 Objective-C method         |                  - |                  - |                 - |                 - |         728 |                753 |
| `-*` of `NSURL` and `CC*`    |                  - |                  - |                 - |                 - |         710 |                979 |
| 1 Swift method (preview)     |                  - |                  - |                 - |                 - |         686 |                869 |

<sub>The values are medians of 10 runs. `-` means that the case doesn't exist on this platform.</sub>

`javax.crypto.*` and `EVP_*` hook more than 500 methods and functions, `-*` of `NSURL` and `CC*` more than 1,200.

### Start an Android App

frooky spawns the app (`-f`) and installs the hooks [before the app's code runs](../startup-and-stability.md#early-hooking). "First screen" is the time that Android reports from the start request until the app has drawn its first screen, including the time in which Frida holds the app:

| App started, first screen            | API 35 x86_64 (ms) | API 36 x86_64 (ms) | API 35 ARM64 (ms) | API 36 ARM64 (ms) |
| ------------------------------------ | -----------------: | -----------------: | ----------------: | ----------------: |
| Without Frida and frooky             |                542 |                490 |              1146 |              1135 |
| Spawned by Frida, no script          |                596 |                552 |              1256 |              1248 |
| frooky, 1 Java method                |               1022 |                972 |              2046 |              1994 |
| frooky, `javax.crypto.*` and `EVP_*` |               1288 |               1222 |              2286 |              2268 |

<sub>The values are medians of 10 runs.</sub>

- **Most of the additional time doesn't depend on the number of hooks:** it comes from the agent and the Java bridge.
- **iOS** isn't in this table, as Frida can't spawn an app with Frida Gadget.

## Memory

What an Android app needs 2 seconds after its first screen (PSS):

| App started, memory                  | API 35 x86_64 (MB) | API 36 x86_64 (MB) | API 35 ARM64 (MB) | API 36 ARM64 (MB) |
| ------------------------------------ | -----------------: | -----------------: | ----------------: | ----------------: |
| Without Frida and frooky             |                 75 |                 82 |                74 |                86 |
| Spawned by Frida, no script          |                 86 |                 93 |                83 |                98 |
| frooky, 1 Java method                |                105 |                110 |               103 |               117 |
| frooky, `javax.crypto.*` and `EVP_*` |                113 |                120 |               112 |               127 |

<sub>The values are medians of 10 runs.</sub>

What an iOS app with Frida Gadget needs 2 seconds after the hooks are ready (memory footprint, as Xcode shows it). The app contains Gadget also without frooky:

| App with Frida Gadget     | iPhone (MB) | iOS Simulator (MB) |
| ------------------------- | ----------: | -----------------: |
| Without frooky            |          18 |                 30 |
| 1 Objective-C method      |          89 |                 79 |
| `-*` of `NSURL` and `CC*` |         101 |                 93 |
| 1 Swift method (preview)  |          90 |                146 |

<sub>The values are medians of 10 runs.</sub>

Most of the memory is needed for the first hook: it comes from the agent and the bridges to Java, Objective-C and Swift. The two platforms count memory differently.

## Stability

Two tests check that the app survives and no event is lost:

| Test                                                                  | API 35 x86_64 | API 36 x86_64 | API 35 ARM64 | API 36 ARM64 | iPhone      | iOS Simulator |
| --------------------------------------------------------------------- | ------------- | ------------- | ------------ | ------------ | ----------- | ------------- |
| Load on hooked functions for 5 seconds per case, with 4 threads       | ✅ 19 of 19   | ✅ 19 of 19   | ✅ 19 of 19  | ✅ 19 of 19  | ✅ 11 of 11 | ✅ 11 of 11   |
| Start the app with hundreds of hooks, with and without `installEarly` | ✅ 40 of 40   | ✅ 40 of 40   | ✅ 40 of 40  | ✅ 40 of 40  | -           | -             |

<sub>The values are the runs that passed. `-` means that the case doesn't exist on this platform.</sub>

- **During the load**, hooks are removed and installed again, frooky stops, libraries load, threads start and end, and hooked functions throw or call themselves. Some cases hook functions that Frida and frooky call too, e.g. `open`, `read`, `malloc` and `HashMap.put()`.
- **A case passes** if the app survives, every recorded call has an event, and no thread waits longer than 2 seconds.
- **In all cases together**, the app made 86 million calls, and frooky recorded 4.8 million events and dropped none. The longest single wait of a thread was 567 ms on Android and 85 ms on iOS, while hooks were removed and installed again.
- **The app starts** use patterns for Java classes and native libraries, both kinds of stack traces, and hooks on `open`, `read` and `close` with a `callerFilter`.

These tests don't cover every app: hooks on some functions are risky in any case, see [Low-Level Functions](../startup-and-stability.md#low-level-functions).

## Test Environment

|             | API 35 x86_64     | API 36 x86_64        | API 35 ARM64      | API 36 ARM64         | iPhone                  | iOS Simulator                          |
| ----------- | ----------------- | -------------------- | ----------------- | -------------------- | ----------------------- | -------------------------------------- |
| **Device**  | Android Emulator  | Android Emulator     | Android Emulator  | Android Emulator     | iPhone 16, no jailbreak | iPhone 18 Pro Max in the iOS Simulator |
| **System**  | Android 15        | Android 16           | Android 15        | Android 16           | iOS 27.3                | iOS 27.2                               |
| **Build**   | `AE3A.240806.043` | `BE2A.250530.026.F3` | `AE3A.240806.043` | `BE2A.250530.026.F3` | `24C69`                 | `24B8117`                              |
| **Kernel**  | Linux 6.6.50      | Linux 6.6.66         | Linux 6.6.30      | Linux 6.6.66         | Darwin 27.3.0           | Darwin 27.3.0                          |
| **RAM**     | 2.5 GB            | 2.5 GB               | 2.5 GB            | 2.5 GB               | 8 GB                    | That of the MacBook                    |
| **Runs on** | Desktop           | Desktop              | MacBook           | MacBook              | Apple A18, 6 cores      | MacBook                                |
| **Frida**   | `frida-server`    | `frida-server`       | `frida-server`    | `frida-server`       | Frida Gadget            | Frida Gadget                           |

| Machine     | Model                      | CPU                           | RAM     | System                      |
| ----------- | -------------------------- | ----------------------------- | ------- | --------------------------- |
| **Desktop** | -                          | AMD Ryzen 9 7950X3D, 16 cores | 46.5 GB | Ubuntu 26.04.1 LTS (64-bit) |
| **MacBook** | MacBook Pro 14-inch (2021) | Apple M1 Pro, 10 cores        | 32 GB   | macOS 27.3                  |

- **Versions:** frooky at commit `3418185`, Frida 17.32.1 and QuickJS, the default runtime.
- **Android emulators** have 4 CPU cores each.
- **frooky ran on the desktop** for all devices, and reached the MacBook and the iPhone over the local network.
- **One device per machine** was measured at a time, with no other programs in use.

## Measure It Yourself

The scripts need the target apps and a checkout of the repository, see [Development](../develop.md#benchmarks). One of them alone, on one device:

```bash
uv run scripts/benchmark.py hooks -d <id>             # Hook Execution
uv run scripts/benchmark.py load -d <id>              # Event Throughput
uv run scripts/benchmark.py install -d <id>           # Hook Installation
uv run scripts/benchmark.py startup -d <id>           # Start and Attach, Memory
uv run scripts/benchmark.py load -d <id> --stress     # Stability
uv run scripts/benchmark.py stress -d <id>              # Stability
```

A run of `benchmark.py hooks` calls the hook for about 60 ms and is the average of its calls. All of them on all devices, with the number of runs of this page, also updates this page:

```bash
uv run scripts/benchmark.py tables --measure results
```
