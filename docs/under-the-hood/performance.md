# Additional Performance Measurements

What [Performance](../performance.md) doesn't show: the installation of hooks, each step of a hook measured on its own, startup, memory and stability. The columns of the tables are the [six devices](../performance.md) of that page. Compare the rows of a column, not the columns, as they are different hardware.

The small text below each table says what the values are: mostly the median of several runs, which is the middle value, so that a single slow run hardly changes it.

<!-- TOC -->

- [Results](#results)
- [Hook Installation](#hook-installation)
  - [Steps](#steps)
  - [Resolve](#resolve)
    - [Exact Names](#exact-names)
    - [Wildcards in Names](#wildcards-in-names)
    - [Wildcards in Classes and Libraries](#wildcards-in-classes-and-libraries)
  - [Install](#install)
  - [Waiting Threads](#waiting-threads)
- [Hook Execution](#hook-execution)
  - [Filter](#filter)
    - [Caller Filter](#caller-filter)
    - [Argument Filter](#argument-filter)
  - [Decode](#decode)
    - [Simple Values](#simple-values)
    - [Complex Objects](#complex-objects)
    - [Large Values](#large-values)
    - [Nested Values](#nested-values)
    - [Decoder Options](#decoder-options)
  - [Stack Trace](#stack-trace)
- [Start and Attach](#start-and-attach)
  - [Attach](#attach)
  - [Start an Android App](#start-an-android-app)
- [Memory](#memory)
- [Stability](#stability)
- [Test Environment](#test-environment)
- [Measure It Yourself](#measure-it-yourself)

<!-- /TOC -->

## Results

| Question                                                                   | Lowest and highest result of the six devices                                                                                                                                                      |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| How long does a [hooked call](../performance.md#hook-execution) take?      | 5-7 µs with a native hook that only records the call. With two arguments and the return value, 13-21 µs in a native hook and 70-110 µs in a Java hook. With all features, 41-83 µs and 130-180 µs |
| How long does the [installation of a hook](#hook-installation) take?       | 0.49-10 ms for one native function, 0.017-0.38 s for the first Java, Objective-C or Swift method. Each further one takes 0.094-2.8 ms, in Swift 26-39 ms                                          |
| What does a call cost that a [filter](#filter) drops?                      | 0.18-2.5 µs with a `callerFilter`, 3.9-8.6 µs with an `argFilter`. Java hooks: 24-44 µs with an `argFilter`                                                                                       |
| How long does it take to [decode](#decode) a value?                        | 0.49-0.75 µs for a native integer, 2.9-6.8 µs for a short text, 0.79-1.3 ms for a Java list with 100 texts                                                                                        |
| How long does it take to record a [stack trace](#stack-trace)?             | 3.3-30 µs with 5 frames                                                                                                                                                                           |
| How many [events](../performance.md#event-throughput) can frooky record?   | 55,000-96,000 events per second, or 16-28 MB per second with long texts, none dropped                                                                                                             |
| How long until the [hooks are ready](#attach)?                             | 0.67-1.1 s after you run `frooky` with one hook, 0.71-1.2 s with several hundred                                                                                                                  |
| How much later does an app show its [first screen](#start-an-android-app)? | 0.48-0.9 s with one hook, 0.73-1.1 s with more than 500                                                                                                                                           |
| How much [memory](#memory) does it need?                                   | 28-41 MB more in an Android app, 71-83 MB on the iPhone, 49-116 MB in the Simulator                                                                                                               |
| Is it [stable](#stability)?                                                | The app survived 98 of 98 load tests and 160 of 160 repeated starts                                                                                                                               |

<sub>The times, the events per second and the memory are medians of several runs.</sub>

## Hook Installation

This happens once per hook, when frooky starts or when a library loads:

```mermaid
flowchart LR
    setup["set up<br/>once"] --> type["find the library,<br/>class or type"] --> method["find the function<br/>or method"] --> decoders["plan the<br/>decoding"] --> hook["install<br/>the hook"]
```

The start of frooky and the connection aren't part of the times, and neither is the time in which a hook [waits](./README.md#hook-initialization) for a library, class or type.

### Steps

How long each step takes for many hooks that are declared with wildcards, in an app that was just started. The charts show four of the six devices, as the other two have similar times:

- **`░` is the time of the steps before, and `█` is what a step adds.** The total is the sum of all added times.
- **Set up once:** what only the first hook of a kind needs, e.g. to load the bridge to Java.
- **Plan the decoding:** frooky chooses the [decoders](../decoders.md) of the arguments and the return value, and works out where each call passes them. In Swift hooks, frida-swift-bridge works out the registers while it installs the hook, so that time is in "install the hooks".
- **Wildcards take the longest.** [Exact names](#exact-names) need less time, above all in native and Java hooks.

Native hooks on all functions `SSL_*` in `lib*.so` on Android, and `CC*` in `lib*.dylib` on iOS:

```text
Install native hooks, █ ≈ 12.1 ms

                       API 35 x86_64         added (ms) total (ms)   API 36 ARM64          added (ms) total (ms)
set up once            █                                       6.9   █                                       9.7
+ find the libraries   ░▏                          +2.5        9.4   ░▏                          +4.1       13.8
+ find the functions   ░████                      +50.8       60.2   ░████                      +48.5       62.3
+ plan the decoding    ░░░░░█                      +7.9       68.1   ░░░░░█                     +10.8       73.1
+ install the hooks    ░░░░░░███████              +82.3      150.4   ░░░░░░███████████████     +181.2      254.3

                       iPhone                added (ms) total (ms)   iOS Simulator         added (ms) total (ms)
set up once            ▏                                       0.3   █                                      13.2
+ find the libraries   ▏                           +3.7        4.0   ░▏                          +4.0       17.2
+ find the functions   ▏                           +5.1        9.1   ░█                          +8.0       25.2
+ plan the decoding    ▏                           +4.3       13.4   ░░▏                         +5.4       30.6
+ install the hooks    ▏                           +5.1       18.5   ░░███                      +34.1       64.7
```

<sub>The added times are medians of 9 runs.</sub>

Java hooks on all methods of the classes `android.security.keystore.*`. For a wildcard, frooky also searches the classes of the app that aren't loaded yet:

```text
Install Java hooks, █ ≈ 19.3 ms

                      API 35 x86_64         added (ms) total (ms)   API 36 ARM64          added (ms) total (ms)
set up once           ███                                    64.8   ██████                                112.8
+ find the classes    ░░░████████               +157.4      222.2   ░░░░░░███████████         +211.5      324.3
+ find the methods    ░░░░░░░░░░░█               +22.3      244.5   ░░░░░░░░░░░░░░░░░██        +32.7      357.0
+ plan the decoding   ░░░░░░░░░░░░▏               +4.3      248.8   ░░░░░░░░░░░░░░░░░░░▏        +6.3      363.3
+ install the hooks   ░░░░░░░░░░░░██             +29.7      278.5   ░░░░░░░░░░░░░░░░░░░██      +42.2      405.5
```

<sub>The added times are medians of 9 runs.</sub>

Objective-C hooks on the methods `-init*` of the classes `NSURL*`:

```text
Install Objective-C hooks, █ ≈ 12.2 ms

                      iPhone                added (ms) total (ms)   iOS Simulator         added (ms) total (ms)
set up once           ▏                                       0.3   █                                      13.2
+ find the classes    ██████████                +124.8      125.1   ░███████████████          +184.5      197.7
+ find the methods    ░░░░░░░░░░█                +14.9      140.0   ░░░░░░░░░░░░░░░░██         +20.6      218.3
+ plan the decoding   ░░░░░░░░░░░█                +7.6      147.6   ░░░░░░░░░░░░░░░░░░█         +9.9      228.2
+ install the hooks   ░░░░░░░░░░░░█               +6.8      154.4   ░░░░░░░░░░░░░░░░░░░██      +27.8      256.0
```

<sub>The added times are medians of 9 runs.</sub>

Swift hooks on all methods of the types `Foundation.IntegerFormatStyle*`:

```text
Install Swift hooks (preview), █ ≈ 22.7 ms

                      iPhone                added (ms) total (ms)   iOS Simulator         added (ms) total (ms)
set up once           ▏                                       0.3   █                                      13.1
+ find the types      ██                         +50.7       51.0   ░██                        +56.5       69.6
+ find the methods    ░░████                     +88.5      139.5   ░░░█████████              +200.8      270.4
+ plan the decoding   ░░░░░░▏                     +0.6      140.1   ░░░░░░░░░░░░▏               +0.9      271.3
+ install the hooks   ░░░░░░███████             +156.0      296.1   ░░░░░░░░░░░░█████████     +201.1      472.4
```

<sub>The added times are medians of 9 runs.</sub>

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

#### Wildcards in Classes and Libraries

How long it takes to resolve a wildcard for several classes, types or libraries. frooky compares it with the names of all of them, then looks for the method or function in each one that matches:

- **The rows say what it searches:** how many classes, types or libraries match, and how many methods or functions they have together if that name is a wildcard too.
- **"No match"** is only the first step, and says how many names there are in total.

| Wildcard in the library, class or type                                         | API 35 x86_64 (ms) | API 36 x86_64 (ms) | API 35 ARM64 (ms) | API 36 ARM64 (ms) | iPhone (ms) | iOS Simulator (ms) |
| ------------------------------------------------------------------------------ | -----------------: | -----------------: | ----------------: | ----------------: | ----------: | -----------------: |
| Native: no match, 353-1,438 libraries                                          |                0.9 |                0.8 |               1.1 |               1.2 |         0.7 |                2.0 |
| Native: 1 function in `lib*.so`, 242-248 libraries                             |                4.9 |                4.6 |               7.2 |               7.4 |           - |                  - |
| Native: `SSL_*` in `lib*.so`, 242-248 libraries with 82,962-87,571 functions   |               46.0 |               44.9 |              46.2 |              47.0 |           - |                  - |
| Native: 1 function in `lib*.dylib`, 184-245 libraries                          |                  - |                  - |                 - |                 - |         5.2 |                7.2 |
| Java: no match, 45,779-48,056 classes                                          |              177.3 |              175.9 |             303.4 |             306.7 |           - |                  - |
| Java: 1 method in `java.security.*`, 76-77 classes                             |              201.6 |              188.9 |             325.4 |             328.9 |           - |                  - |
| Java: `*` in `android.security.keystore.*`, 35-36 classes with 259-270 methods |              218.0 |              220.7 |             363.7 |             367.5 |           - |                  - |
| Objective-C: no match, 99,531-108,931 classes                                  |                  - |                  - |                 - |                 - |        95.3 |              127.6 |
| Objective-C: 1 method in `NSURL*`, 52 classes                                  |                  - |                  - |                 - |                 - |       100.6 |              132.5 |
| Objective-C: `-init*` in `NSURL*`, 52 classes with 3,054-3,065 methods         |                  - |                  - |                 - |                 - |       112.3 |              147.9 |
| Objective-C: 1 method of `NSData` with `includeSubclasses`, 49 classes         |                  - |                  - |                 - |                 - |        95.5 |               15.7 |
| Swift: no match, 50,997-57,969 types                                           |                  - |                  - |                 - |                 - |        48.4 |               54.0 |
| Swift: 1 method in `Foundation.URL*`, 30 types                                 |                  - |                  - |                 - |                 - |       245.4 |              606.1 |
| Swift: `*` in `Foundation.URL*`, 30 types with 160-178 methods                 |                  - |                  - |                 - |                 - |       272.7 |              604.2 |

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

### Waiting Threads

While frooky resolves and installs hooks, a thread that calls a hook can wait once. This is the longest wait in all cases of this chapter:

| Longest wait          | API 35 x86_64 (ms) | API 36 x86_64 (ms) | API 35 ARM64 (ms) | API 36 ARM64 (ms) | iPhone (ms) | iOS Simulator (ms) |
| --------------------- | -----------------: | -----------------: | ----------------: | ----------------: | ----------: | -----------------: |
| Native hooks          |                128 |                138 |               195 |               212 |          11 |                 57 |
| Java hooks            |                 48 |                 35 |                65 |                58 |           - |                  - |
| Objective-C hooks     |                  - |                  - |                 - |                 - |         100 |                198 |
| Swift hooks (preview) |                  - |                  - |                 - |                 - |         139 |                262 |

<sub>The values are the longest single wait in all 7 runs, not medians. `-` means that the case doesn't exist on this platform.</sub>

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

#### Complex Objects

frooky reads several fields of one object, or calls its methods:

| Complex object                                        | API 35 x86_64 (µs) | API 36 x86_64 (µs) | API 35 ARM64 (µs) | API 36 ARM64 (µs) | iPhone (µs) | iOS Simulator (µs) |
| ----------------------------------------------------- | -----------------: | -----------------: | ----------------: | ----------------: | ----------: | -----------------: |
| Native: a `struct sockaddr *` with an IPv4 address    |                3.3 |                3.2 |               5.6 |               5.7 |         3.2 |                4.3 |
| Java: an `Intent` without extras                      |               44.3 |               48.2 |              69.0 |              73.2 |           - |                  - |
| Java: a `KeyGenParameterSpec`, through its getters    |              367.0 |              354.7 |             430.9 |             443.1 |           - |                  - |
| Objective-C: an `NSURLRequest`, by its `-description` |                  - |                  - |                 - |                 - |         4.6 |                6.1 |
| Swift: a struct of 4 `Int`                            |                  - |                  - |                 - |                 - |         9.8 |               11.6 |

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

Lists in lists. With 10 elements per level, 1 / 2 / 3 levels hold 10 / 100 / 1,000 short texts. With 1 element per level, the lists go down to the default `maxDepth` of 10. Native decoders don't nest:

| Nested lists                                                    | API 35 x86_64 (µs) | API 36 x86_64 (µs) |  API 35 ARM64 (µs) |  API 36 ARM64 (µs) |     iPhone (µs) | iOS Simulator (µs) |
| --------------------------------------------------------------- | -----------------: | -----------------: | -----------------: | -----------------: | --------------: | -----------------: |
| Java: `ArrayList`, 10 elements per level, 1 / 2 / 3 levels      |  94 / 1041 / 10304 |  95 / 1100 / 10696 | 150 / 1659 / 16522 | 146 / 1658 / 16696 |               - |                  - |
| Java: `ArrayList`, 1 element per level, 1 / 5 / 10 levels       |  23 /  148 /   298 |  25 /  151 /   305 |  36 /  239 /   489 |  37 /  233 /   472 |               - |                  - |
| Objective-C: `NSArray`, 10 elements per level, 1 / 2 / 3 levels |                  - |                  - |                  - |                  - | 32 / 324 / 3358 |    43 / 439 / 4408 |
| Objective-C: `NSArray`, 1 element per level, 1 / 5 / 10 levels  |                  - |                  - |                  - |                  - |  6 /  16 /   30 |     7 /  21 /   39 |
| Swift: `[String]`, 10 elements per level, 1 / 2 / 3 levels      |                  - |                  - |                  - |                  - | 15 / 188 / 1689 |    19 / 230 / 2306 |

<sub>The values are medians of 9 runs. `-` means that the case doesn't exist on this platform.</sub>

#### Decoder Options

[Decoders](../decoders.md#built-in-decoders) that a hook file selects with `decoder`:

| `decoder`                            | API 35 x86_64 (µs) | API 36 x86_64 (µs) | API 35 ARM64 (µs) | API 36 ARM64 (µs) | iPhone (µs) | iOS Simulator (µs) |
| ------------------------------------ | -----------------: | -----------------: | ----------------: | ----------------: | ----------: | -----------------: |
| Native: `bitmask` of 4 flags         |                4.1 |                4.0 |               6.7 |               6.9 |         5.0 |               11.0 |
| Native: `hex` of 1,000 bytes         |                3.2 |                3.2 |               4.2 |               4.2 |         2.8 |                3.7 |
| Native: `fd` of a socket             |               15.0 |               14.1 |              23.4 |              23.6 |        10.4 |               13.9 |
| Native: `base64` of 1,000 characters |               84.7 |               84.6 |              96.6 |              97.2 |        70.3 |              101.1 |
| Java: `getters` of a `Currency`      |               43.8 |               37.9 |              64.4 |              54.8 |           - |                  - |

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
