# Under the Hood: Native Hooks

How frooky hooks functions of native libraries (`module:` collections), on Android and iOS. What all hook kinds share is in [Under the Hood](./README.md), [Decoders](./decoders.md), [Events](./events.md) and [Scripts and Runtimes](./runtime.md). How to write native hooks is in [Hook Declaration](../hook-declaration.md#native-hooks).

> [!NOTE]
> **Optional reading.** You don't need this page to use frooky, to write hook files or to read the output: the pages of the [documentation index](../README.md) have all you need for that.

<!-- TOC -->

- [Overview](#overview)
  - [Android and iOS](#android-and-ios)
- [Life of a Hook](#life-of-a-hook)
  - [Resolve the Module](#resolve-the-module)
  - [Resolve the Symbol or Offset](#resolve-the-symbol-or-offset)
  - [Install the Hook](#install-the-hook)
  - [Timing on Android](#timing-on-android)
  - [Safe Default on Android: Wait for `targetReady`](#safe-default-on-android-wait-for-targetready)
  - [Danger Zone: Early Hooking on Android](#danger-zone-early-hooking-on-android)
    - [Where Native Libraries (`lib*.so`) Are Loaded Earliest](#where-native-libraries-libso-are-loaded-earliest)
    - [Installing While a Module Loads](#installing-while-a-module-loads)
  - [Timing on iOS](#timing-on-ios)
- [Filters](#filters)
  - [Caller Filters](#caller-filters)
  - [The Path of a Native Call](#the-path-of-a-native-call)
  - [Which Listener a Function Gets](#which-listener-a-function-gets)
  - [Keeping the Module Ranges Current](#keeping-the-module-ranges-current)
  - [Danger Zone: Blocked Native Functions](#danger-zone-blocked-native-functions)
- [Decoders](#decoders)
  - [Known Functions](#known-functions)
  - [Structs](#structs)
  - [Platform-Dependent Decoders](#platform-dependent-decoders)
- [Capture](#capture)
  - [Set Values](#set-values)
  - [C++ Exceptions on Android](#c-exceptions-on-android)
- [Stack Traces](#stack-traces)
  - [Unsafe Calls](#unsafe-calls)
    - [Known Deadlock on iOS](#known-deadlock-on-ios)
  - [How Native Stack Traces Are Captured](#how-native-stack-traces-are-captured)
- [Caching](#caching)

<!-- /TOC -->

## Overview

frooky hooks a native function with Frida's Interceptor, which overwrites the first instructions of the function with a jump. So every call runs the hook, whoever makes it. Two things are special about native functions:

- **They have no types.** A compiled function is only machine code at an address, and doesn't say which arguments it takes. frooky needs the types from the hook file, or from its own list of [known functions](#known-functions).
- **Some are called all the time,** e.g. `malloc` or `read`, on many threads at once. But a hook runs JavaScript, which only one thread at a time can do: it has the **JavaScript lock**, and all others wait for it. Much of this page is about calls that never get into JavaScript, and about threads that must not wait.

For example, this hook records which files `libapp.so` opens:

```yaml
module: libc.so
hooks:
  - symbol: open
    settings:
      callerFilter: { equals: libapp.so }
```

1. **Find:** `libc.so` is already loaded, so frooky finds `open` right away, see [Life of a Hook](#life-of-a-hook).
2. **Wait:** if frooky starts the app on Android, it only installs the hook at [`targetReady`](#timing-on-android), shortly before the code of the app runs.
3. **Install:** `open` is a known function. frooky works out in which registers its arguments are and how to decode them, see [Capture](#capture) and [Decoders](#decoders).
4. **Filter:** in each call of `open`, C code looks at the return address. A call that doesn't come from `libapp.so` goes on at once, see [Filters](#filters).
5. **Record:** for the other calls, JavaScript decodes the arguments, and after the call the file descriptor that `open` returns.

**Sources:** [`nativeHookManager.ts`](../../frooky/agent/src/shared/native/hook/nativeHookManager.ts) (finds and installs the hooks, and records the calls)

### Android and iOS

Both platforms share nearly all code of the native hooks, but the system below it differs:

| Topic                                         | Android                                                | iOS                                                                                                   |
| --------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| Libraries are loaded by                       | The linker (`linker64`)                                | dyld                                                                                                  |
| The C library is                              | `libc.so`                                              | Many `libsystem_*.dylib`. `libSystem.B.dylib` exports the functions of all of them                    |
| A hook is installed                           | By default from [`targetReady`](#timing-on-android) on | [As soon as its module is loaded](#timing-on-ios)                                                     |
| A C++ exception that leaves a hooked function | Needs [help from frooky](#c-exceptions-on-android)     | Is handled by Frida. On an iPhone without a jailbreak, [the app ends](../ios.md#what-crashes-the-app) |

**On an iPhone without a jailbreak,** the code of iOS can't be changed. A hook on a function of iOS only sees the calls that go through the imports of the app's own binaries, if `gum-graft` has prepared them. Frida reports no error if none of them imports the function. So frooky compares its hooks with these imports, and [warns](../ios.md#missing-events) about those that never see a call.

**Methods of Objective-C and Swift (preview)** are native code too. Their hooks use the caller filters, the checks for unsafe calls and the stack traces of this page. Objective-C hooks also use its decoders for C values.

**Sources:** [`appImports.ts`](../../frooky/agent/src/ios/appImports.ts) (the imports of an app on iOS)

## Life of a Hook

```mermaid
flowchart LR
    decl(["a hook names<br/>a module"]) --> loaded{"loaded?"}
    loaded -->|yes| find["find the function<br/>in the module"]
    loaded -->|no| wait(["waiting"])
    wait -->|"the app<br/>loads it"| find
    find -->|missing| nf(["not found"])
    find -->|found| ready["Android: wait for<br/>targetReady"]
    ready --> hooked(["hooked"])
```

### Resolve the Module

An app can load a library at any time. The library then runs its first code at once: its constructors, and on Android also `JNI_OnLoad`. If frooky searched for new libraries every few milliseconds, it would miss these calls. So it takes part in the loading:

- **A module that is already loaded,** e.g. `libc.so`, is found by its name right away.
- **For any other module, Frida calls frooky while the system loads it:** on the thread that loads the module, inside the linker or dyld, and before any code of the module runs.

For example, a hook names `check_license` in `libapp.so`, and the app calls `System.loadLibrary("app")`. The linker maps `libapp.so` into memory. At this moment, Frida calls frooky, which finds `check_license` and hooks it. Only then does the linker run the constructors of `libapp.so`.

frooky also looks for the function at this moment if the hook then has to wait for `targetReady`. So a misspelled name is reported early.

**A pattern,** e.g. `lib*.so`, can match hundreds of modules. Reading all their exports in JavaScript would take too long, so Frida's `ApiResolver` searches them in C. But its patterns also match the path of a module, and `?` is a wildcard too. So frooky compares each result again. For a pattern with `?`, `!` or `/`, it reads the exports of each matching module itself.

**Sources:** [`nativeModuleWatcher.ts`](../../frooky/agent/src/shared/native/nativeModuleWatcher.ts) (the hooks that wait for a module), [`moduleRegistry.ts`](../../frooky/agent/src/shared/gum/moduleRegistry.ts) (notices new modules)

### Resolve the Symbol or Offset

The Interceptor overwrites up to 16 bytes at the address that it gets, whatever is there. If this is data and not code, the app reads broken data and can crash. So frooky checks each address first:

| The hook has | The address is                          | frooky skips                                                                    |
| ------------ | --------------------------------------- | ------------------------------------------------------------------------------- |
| A `symbol`   | The one in the exports of the module    | A variable, and a function that the module only uses from another library       |
| An `offset`  | The start of the module plus the offset | An address outside the module, in its file header, or in a section without code |

- **A function of another library:** Frida searches like `dlsym()`, so it also finds `malloc` of `libc.so` in a module that only uses it. frooky doesn't hook it there, and names the right library in a warning.
- **While a module loads,** this search isn't possible: Android's linker ends the app if somebody asks it for a symbol then. So frooky reads the list of exports of the module itself, which only has its own functions. That way, a hook finds the same functions in both cases.
- **The section says what is code,** e.g. `.text` on Android and `__text` on iOS. Executable memory alone doesn't prove it, as a small library often has its constants there too. Only in an Android library without a list of sections, which it doesn't need to run, does frooky accept any executable address.

**Sources:** [`nativeAddressResolver.ts`](../../frooky/agent/src/shared/native/hook/nativeAddressResolver.ts) (the checks, and the search with a pattern)

### Install the Hook

What is the same in all calls is worked out only once, when the hook is installed: the [decoders](#decoders), [where each argument is](#capture), the bytes that a [`set`](#set-values) writes, and the addresses for the [`callerFilter`](#caller-filters).

Then the function gets a listener, which runs [all hooks on this function](./README.md#several-hooks-on-one-method-or-function). frooky detaches it after the last hook is gone, except on an iPhone without a jailbreak, where this [can crash the app](./README.md#keeping-hooks-current).

**Sources:** [`functionListeners.ts`](../../frooky/agent/src/shared/gum/functionListeners.ts) (the listener of a function)

### Timing on Android

A hook only records the calls after its installation, so the moment matters most while an app starts. An app that frooky starts goes through three stages:

| Stage                  | What runs                                                                                                                                   | Native hooks that are installed                                           |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| **1. Paused at spawn** | Nothing. The process has just been forked from Zygote, with the libraries that Zygote loads for all apps, e.g. `libc.so` and `libcrypto.so` | Those with `installEarly: true` in a loaded library                       |
| **2. Resumed**         | The Android runtime and the framework, and at the end the [component factory](#where-native-libraries-libso-are-loaded-earliest) of the app | Those with `installEarly: true` in a library that loads                   |
| **3. `targetReady`**   | The code of the app, once the waiting hooks are installed                                                                                   | All others. One in a library that loads later is installed while it loads |

If you attach to a running app, it is already in stage 3. [App Startup per Platform](./README.md#app-startup-per-platform) says which hooks of the other kinds wait for `targetReady`, and how frooky notices this moment.

### Safe Default on Android: Wait for `targetReady`

Without `installEarly: true`, a native hook waits for `targetReady`, even if its library is loaded long before.

The reason is what else runs in stage 2: ART starts its own threads, prepares its handling of signals and connects the app to the binder. These threads call functions such as `read`, `close` and `malloc` too. With a hook on them, they all need the JavaScript lock. This can deadlock the app, or take so long that Android ends it (ANR).

What a hook misses by this depends on its library:

- **Loaded in stage 3:** nothing, as the hook is installed before the first code of the library runs.
- **Loaded before,** e.g. `libc.so`: the calls until `targetReady`. If the library loads in stage 2, frooky warns, as these are also the calls of its constructors and of `JNI_OnLoad`.

### Danger Zone: Early Hooking on Android

`installEarly: true` installs a hook in stage 1 or 2, with the risk of a deadlock. [Hook Installation Timing](../hook-installation-timing.md#installearly-hook-before-targetready) says when you need it, and why the hook should have a `callerFilter`. What such a filter changes:

- **With `{ equals: libapp.so }`,** C code drops the calls of the runtime, so they don't need the JavaScript lock, see [The Path of a Native Call](#the-path-of-a-native-call).
- **With `not`,** the filter also lets calls through from code outside any module. That includes Frida's own code, which calls e.g. `write` while it holds a lock. So the risk stays. On a frequent function of the C library, frooky warns about such a filter, and about a hook without one.

#### Where Native Libraries (`lib*.so`) Are Loaded Earliest

Nearly all apps load their own libraries in stage 3, so their hooks need no `installEarly: true`. An app can load a library in these places, from the earliest on:

1. **The component factory** (`android:appComponentFactory` in the manifest), in stage 2. It is the only code of an app that runs [before `targetReady`](./README.md#android-targetready).
2. **The static initializer of the `Application` class,** e.g. `static { System.loadLibrary("app"); }`. This is the earliest place in most apps, right after `targetReady`.
3. **`Application.attachBaseContext()`,** often used by security SDKs, and by apps that unpack their code.
4. **A `ContentProvider`.** Many SDKs have one of their own to start early, as Android creates it before `Application.onCreate()`.
5. **`Application.onCreate()` and `Activity.onCreate()`,** the usual places.

The app of the example [`04_before_target_ready.yaml`](../examples/android/native/08_early_hooking/04_before_target_ready.yaml) loads a library in the first, the second and the fourth place.

#### Installing While a Module Loads

frooky installs a hook [while the linker loads the library](#resolve-the-module). As soon as frooky returns, the linker runs the constructors of the library, so the hook has to be active by then. Frida collects the changes of the code while JavaScript runs, and writes them to memory when the thread leaves JavaScript. That is exactly when frooky returns to the linker, so the constructors run with the hooks. The same applies on iOS.

**Sources:** [`nativeModuleWatcher.ts`](../../frooky/agent/src/shared/native/nativeModuleWatcher.ts) (runs inside the linker), [`nativeHookChecks.ts`](../../frooky/agent/src/shared/native/hook/nativeHookChecks.ts) (the warnings about risky hooks)

### Timing on iOS

iOS has [no `targetReady`](./README.md#ios-no-targetready), so no hook waits for it, and `installEarly` has no effect. A hook in a loaded module is installed right away, and any other one while dyld loads its module, before the initializers of the module run. Nothing protects the startup: a hook on a function such as `read` runs from the first call on.

## Filters

What is special about a native hook is its `callerFilter`. An `argFilter` and a `returnFilter` work [as in all other hooks](./README.md#argument-and-return-filters).

### Caller Filters

A `callerFilter` compares the name of the module that makes the call. A stack walk could find this module, but it takes time, and in some calls it is [unsafe](#unsafe-calls).

frooky doesn't need one. In each call, the processor keeps the address where the caller goes on afterwards, on ARM64 in a register and on x86_64 on the stack. This **return address** is in the code of the caller. So frooky only has to know which module is at this address.

For example, a hook on `open` has `callerFilter: { equals: libapp.so }`, and `libapp.so` is in memory from `0x7a10000000` to `0x7a10080000`:

| Return address of the call | It is in    | The call is |
| -------------------------- | ----------- | ----------- |
| `0x7a10012a34`             | `libapp.so` | recorded    |
| `0x7b20445c10`             | `libart.so` | dropped     |

- **With `not`,** frooky records the calls from everywhere between the matching modules. That includes code outside any module, e.g. what ART compiles while the app runs.
- **Only the direct caller counts,** also if this is another library that `libapp.so` has called, see [Filter by Caller](../event-filters.md#native-objective-c-and-swift-hooks).

**Sources:** [`nativeCallerFilter.ts`](../../frooky/agent/src/shared/gum/nativeCallerFilter.ts) (the addresses of the matching modules)

### The Path of a Native Call

A hook on `malloc` with a `callerFilter` drops nearly every call. In JavaScript, each of these calls would wait for the JavaScript lock, and entering JavaScript takes much longer than comparing an address. So C code checks the filter first, which Frida compiles in the app (`CModule`):

```mermaid
flowchart TD
    call(["a thread calls malloc()"]) --> check{"C code: is the return address<br/>in a matching module?"}
    check -->|no| count["count the call"]
    check -->|yes| js["JavaScript: run the hooks"]
    count --> original(["malloc() runs"])
    js --> original
```

If 3 of 10,000 calls come from `libapp.so`, JavaScript only runs for these 3. [Dropped Calls](../performance.md#dropped-calls) shows how much time this saves.

- **If a function has several hooks,** the C code lets a call through if one of their filters matches. In JavaScript, each hook then checks its own filter again.
- **The C code is compiled once,** and only if a hook has a `callerFilter`. As this takes a while, frooky does it before it installs the first hook, and not while a thread of the app waits.

**Sources:** [`nativeFilteredListener.ts`](../../frooky/agent/src/shared/gum/nativeFilteredListener.ts) (the C code)

### Which Listener a Function Gets

The code that Frida calls for a hooked function is its listener. The one in C only gives JavaScript copies of up to 16 arguments and of the return value, and the address of the saved registers. So a function only gets it if this is true for each of its hooks:

| The hook                                       | Why                                                                                                                         |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| has a `callerFilter`                           | Without one, JavaScript has to look at every call anyway                                                                    |
| records no native stack trace                  | Frida can only start a stack walk at the call if it has its own object for the registers, which a listener in C doesn't get |
| sets no value ([`set`](../set-values.md))      | A change of a copy doesn't reach the app                                                                                    |
| reads no `float` or `double`, or runs on ARM64 | They are in registers of their own. frooky finds these among the saved ones on ARM64, but not on x86_64                     |
| reads at most 16 other arguments               | The C code passes no more of them on                                                                                        |

Otherwise, the function has a listener in JavaScript, which checks the filters itself. The same applies to every function on an iPhone without a jailbreak, where [C code can't be compiled](./runtime.md#compiled-c-code).

frooky checks the rules again when a hook is added or removed, e.g. in [watch mode](../cli.md#watch-mode). With `-vv`, the log says which listener a function has. Here, `malloc` has got a second hook with a `callerFilter`, which also records native stack traces:

```text
DEBUG  Caller filter on libc.so!malloc: checked in JS, as a hook records native stack traces
DEBUG  Caller filter on libc.so!free: checked in native code
```

**Sources:** [`functionListeners.ts`](../../frooky/agent/src/shared/gum/functionListeners.ts) (chooses and changes the listener)

### Keeping the Module Ranges Current

The C code compares the return address with a list of the address ranges of the matching modules. Many threads read this list, while others load and unload libraries. If a thread had to lock the list, all callers of `malloc` would wait for each other.

So frooky never changes a list that is in use. It writes a new one, and then replaces the pointer to the current list in a single step:

```text
libapp.so loads:         current ──> [ libapp.so ]

libplugin.so loads too:              [ libapp.so ]                  stays in memory
                         current ──> [ libapp.so, libplugin.so ]    a new list
```

A call sees either the old list or the new one, never half of one. The old list stays in memory, as a thread may still be reading it.

Before a matching module is loaded, the list is empty, and every call is dropped. With `not`, it then has one range with all addresses, and every call is recorded.

**Sources:** [`nativeCallerFilter.ts`](../../frooky/agent/src/shared/gum/nativeCallerFilter.ts) (the ranges), [`nativeFilteredListener.ts`](../../frooky/agent/src/shared/gum/nativeFilteredListener.ts) (the list for the C code)

### Danger Zone: Blocked Native Functions

Most risky hooks only need care, and frooky warns about them. A few functions break the app however they are hooked. So frooky doesn't hook them, or leaves out their stack traces, see [Blocked Functions](../app-stability.md#blocked-functions) for the list. These are the problems:

- **The Interceptor needs the function itself:** `pthread_getspecific` and `pthread_setspecific`. Installing the hook already hangs the app.
- **V8 calls it while it runs a hook** (only with `--runtime v8`): `memset` and `clock_gettime`. The hook on them would enter V8 a second time, which crashes the app (`SIGTRAP`).
- **Frida's memory allocator calls it while it holds its lock:** `mmap`, `mmap64`, `munmap` and `mremap`, for large blocks. The hook needs memory too, and waits for the same lock forever. This takes code of Frida on a thread of the app, e.g. of a Java hook, and depends on the memory in use, so it can happen late. The allocator doesn't call `mprotect`, so you can hook that one.
- **It looks at its caller:** `dlopen`. By the address of the caller, Android's linker decides which libraries it may load (its namespace). With a hook, this is an address of Frida, so libraries of the system fail to load, e.g. graphics drivers. iOS has no such namespaces.
- **Its stack can't be walked:** `sigprocmask`. ART calls it where it handles signals (`libsigchain.so`), and Frida's accurate stack walk crashes there (`SIGSEGV`), also after `targetReady`. So frooky hooks the function, but records no stack traces.

A pattern such as `pthread_*` still hooks the other functions that it matches. In a hook by `offset`, frooky can't detect these functions, as it only knows their names.

The hangs and crashes were measured on Android 15 (x86_64), those of the allocator also on Android 16 and on ARM64. On iOS, nothing was measured. frooky skips the hooks whose cause is likely the same there, and says so in the warning. It isn't known whether V8 calls `clock_gettime` during a hook on iOS.

**Sources:** [`nativeHookChecks.ts`](../../frooky/agent/src/shared/native/hook/nativeHookChecks.ts) (the list of the blocked functions)

## Decoders

The content of a register doesn't say whether it is a number, or the address of a text, a struct or a function. So only the declared type decides how a C value is decoded, and frooky chooses the decoder when it installs the hook.

It does this [as in all other hooks](./decoders.md), but first it has to find out what the name of a type stands for. For example, `GLenum` is a name of OpenGL:

```yaml
types:
  GLenum: unsigned int
  GLsizei: int

hookCollections:
  - module: libGLESv2.so
    hooks:
      # void glDrawBuffers(GLsizei n, const GLenum *bufs)
      - symbol: glDrawBuffers
        params:
          - [GLsizei, n]
          - [const GLenum *, bufs, { slice: { length: n } }]
```

1. **Follow the name:** a `const` doesn't matter for decoding, so `bufs` is a pointer to `GLenum`, which stands for `unsigned int`. frooky looks for a name in `types` of the hook file, then in the [registry](./decoders.md#registries) of the platform (`pid_t`, `jint`, `NSInteger`), and at last among the types of C itself.
2. **Look at the form:** a number, a pointer, an array or a struct. `bufs` points to numbers of 4 bytes, and the `slice` says how many. So the event has a list, e.g. `[36064, 36065]`. [Decoders for Native Hooks](../decoders/native.md#pointers-and-arrays) says what it has for the other forms.
3. **Show the declared name:** the event names the type as the hook file does, `const GLenum *`.

**A wrong `jstring` doesn't crash the app.** This type is a reference to an object of Java, and ART ends the app if somebody uses a wrong one. So frooky first follows the reference in the memory of ART itself, and checks whether an object of this class is there.

Where ART keeps its references can differ between two builds. So frooky looks for the places with references that it knows, and tries them with others: 600 local ones, global and weak ones, and the arguments of a Java method that it hooks for a moment. This happens before the first native hook with such a type is installed. If something doesn't fit, frooky warns, and takes each value of this kind for a reference. Objects are still shown then, but a value that is declared wrongly can end the app.

**Sources:** [`nativeTypes.ts`](../../frooky/agent/src/shared/native/nativeTypes.ts) (what a name stands for, and its form), [`nativeDecodingRules.ts`](../../frooky/agent/src/shared/native/decoders/framework/nativeDecodingRules.ts) (the decoder for each form), [`androidNativeRegistry.ts`](../../frooky/agent/src/android/native/decoders/framework/androidNativeRegistry.ts), [`iosNativeRegistry.ts`](../../frooky/agent/src/ios/native/decoders/framework/iosNativeRegistry.ts) (the names that frooky knows), [`artReferences.ts`](../../frooky/agent/src/android/java/artReferences.ts) (references to objects of Java)

### Known Functions

`open`, `SSL_write` and other [known functions](../hook-declaration.md#known-functions) need no declaration, as frooky has a table with their **frooky signatures**. For any other function, it would have to guess the types from the content of the registers, and would be wrong too often.

A frooky signature is made from the public specification of the function. A script takes the types from the C signature in the headers of the SDK, e.g. `int open(const char *, int, ...)`. What only the documentation says, e.g. that `open` returns a file descriptor, comes from a mapping that developers write, see [Lists of Known C Functions](../../known-c-apis/README.md). The table is a part of the agent, so frooky needs no SDK and no network for it.

One table has to fit every version of Android or iOS. The public C API of a platform never changes, as this would break the apps that are already compiled. BoringSSL doesn't promise that. So most of its functions in the table are in OpenSSL too, with the same parameters. The few others, with which apps verify certificates and use AES-GCM, could change in a later version.

**Sources:** [`knownFunctions.ts`](../../frooky/agent/src/shared/native/knownFunctions.ts) (the search), [`androidKnownFunctions.generated.ts`](../../frooky/agent/src/android/native/decoders/framework/androidKnownFunctions.generated.ts), [`iosKnownFunctions.generated.ts`](../../frooky/agent/src/ios/native/decoders/framework/iosKnownFunctions.generated.ts) (the tables)

### Structs

In memory, a struct is only a row of bytes, and nothing says where a field starts. For a struct of the [hook file](../decoders/native.md#structs), frooky works this out as a C compiler does: a number or a pointer starts at a multiple of its own size. For example:

```yaml
types:
  struct message:
    fields:
      - [uint8_t, version]
      - [uint32_t, length]
      - [const uint8_t *, payload, { slice: { length: length } }]
```

| Bytes   | Content                                                    |
| ------- | ---------------------------------------------------------- |
| 0       | `version`                                                  |
| 1 to 3  | Nothing, as `length` has 4 bytes: it starts at 4, not at 1 |
| 4 to 7  | `length`                                                   |
| 8 to 15 | `payload`, an address                                      |

An array goes by the size of its elements, and a struct inside a struct by its largest number or pointer. The size of a struct is rounded up in the same way, so that the next one in a list starts at the right place.

- **[Known structs](../decoders/native.md#known-structs)** can differ between processors. `st_mode` in Android's `struct stat`, for example, is at byte 16 on ARM64, and at byte 24 on x86_64. So a script asks the compiler of the SDK for the place of each field.
- **A struct that points to another one of its type,** as in a linked list, is followed until `maxDepth`.

**Sources:** [`nativeStructs.ts`](../../frooky/agent/src/shared/native/nativeStructs.ts) (where the fields are), [`structs.yaml`](../../known-c-apis/structs.yaml) (the list of the known structs), [`androidKnownStructs.generated.ts`](../../frooky/agent/src/android/native/decoders/framework/androidKnownStructs.generated.ts), [`iosKnownStructs.generated.ts`](../../frooky/agent/src/ios/native/decoders/framework/iosKnownStructs.generated.ts) (their tables)

### Platform-Dependent Decoders

The same number can mean something else on another system. Error 11 is `EAGAIN` on Android, but `EDEADLK` on iOS. In the `flags` of Android's `open`, `0x10000` is `O_DIRECT` on ARM64, but `O_DIRECTORY` on x86_64. So a script takes these constants from the headers too, for each platform and processor.

Two values are also read in different ways:

| Value                    | Android                                                                                   | iOS                                                           |
| ------------------------ | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| A file descriptor (`fd`) | The link `/proc/self/fd/<fd>` points to its path, or to `socket:[<inode>]`                | `fcntl()` gives its path (`F_GETPATH`), but none for a socket |
| A socket address         | Bytes 0 and 1 are the address family. The name of a Unix socket doesn't have to be a path | Byte 0 is the length, and byte 1 the address family           |

**Sources:** [`fileDescriptors.ts`](../../frooky/agent/src/shared/native/decoders/helpers/fileDescriptors.ts) (file descriptors and socket addresses), [`system_constants.yaml`](../../known-c-apis/system_constants.yaml) (the list of the constants), [`androidSystemConstants.generated.ts`](../../frooky/agent/src/android/native/decoders/framework/androidSystemConstants.generated.ts), [`iosSystemConstants.generated.ts`](../../frooky/agent/src/ios/native/decoders/framework/iosSystemConstants.generated.ts) (their tables)

## Capture

[Capture an Event](./events.md#capture-an-event) has the steps of a recorded call. What is special about C is how frooky finds the arguments. The compiler has put them where the calling convention of the platform says, and that only depends on their types:

| Argument              | ARM64                                                                   | x86_64                                                   |
| --------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------- |
| Integers and pointers | The first 8 in `x0` to `x7`                                             | The first 6 in `rdi`, `rsi`, `rdx`, `rcx`, `r8` and `r9` |
| `float` and `double`  | The first 8 in the floating-point registers `v0` to `v7`                | The first 8 in `xmm0` to `xmm7`                          |
| All others            | On the stack, in 8 bytes each. On iOS, each one only takes its own size | On the stack, in 8 bytes each                            |

So one wrong type can make other values wrong too. For example, `void set_volume(int channel, double volume, const char *name)` on ARM64:

| The hook declares `volume` as | `channel` | `volume`                      | `name`                |
| ----------------------------- | --------- | ----------------------------- | --------------------- |
| `double`                      | `x0`      | `v0`                          | `x1`                  |
| `long`, which is wrong        | `x0`      | `x1`: the address of the name | `x2`: any other value |

That is also why frooky skips a hook with a type that it doesn't know.

- **`out` parameters:** frooky reads the memory after the call, but the register with its address has another content by then. So it keeps the address from the start of the call.
- **`errno`:** any call of the C library can change it, also one by frooky itself, e.g. `readlink()` for `decoder: fd`. So frooky takes it before it decodes anything.
- **Optional arguments** (`...`): on iOS, they are always on the stack. A hook can't say that a parameter is optional, so frooky would look for it in a register, see [C Functions](../hook-declaration.md#c-functions).

**Sources:** [`nativeFloatArgs.ts`](../../frooky/agent/src/shared/gum/nativeFloatArgs.ts) (where each argument is)

### Set Values

[Set Values](./README.md#set-values) explains how a [`set`](../set-values.md) works in all kinds of hooks. In C, the new value is often a text or bytes, but the function only gets their address. For example, a hook on `fopen` has `[const char *, path, { set: /dev/null }]`:

1. **When the hook is installed,** frooky reserves memory for `/dev/null` and a `0` byte.
2. **In each call,** it writes the text there again, as the app can have changed it. Then it puts the address of this memory into the register of `path`, on ARM64 `x0`.
3. **`fopen` opens `/dev/null`.** The text of the app doesn't change.

**Sources:** [`nativeSetValue.ts`](../../frooky/agent/src/shared/native/hook/nativeSetValue.ts) (what is written), [`nativeValueChanges.ts`](../../frooky/agent/src/shared/native/hook/nativeValueChanges.ts) (where and when)

### C++ Exceptions on Android

When an app throws a C++ exception, its C++ runtime goes up the stack from one return address to the next, and looks up how to leave each function. But a hooked function returns to code of Frida, about which the runtime finds nothing. So it ends the app with `abort()`, even if the app would catch the exception.

Frida solves this, but only for its own copy of the C++ runtime. The libraries of an Android app bring copies of their own, inside of them or as `libc++_shared.so`. But every copy asks the linker the same question, with `dl_iterate_phdr()`: which module is at this address? So frooky hooks this function, and gives the missing answers.

In the example [`04_exceptions.yaml`](../examples/android/native/02_parameters_and_return_values/04_exceptions.yaml), `parse_port()` throws an exception, and `port_or_default()` catches it. Both are hooked:

1. **The C++ runtime asks for the address to which `parse_port()` returns.** The linker knows no module there, as it is code of Frida.
2. **frooky searches the running calls of hooked functions on this thread.** The address belongs to the one of `parse_port()`, and Frida has kept its real caller.
3. **frooky answers with a module that doesn't exist.** Its unwind information (`.eh_frame`) only says: go on at the real caller. So the C++ runtime comes to `port_or_default()`, and runs its `catch`.

**The same question tells frooky which calls the exception is about to leave.** Frida doesn't tell their hooks, as these calls never return. frooky marks them, and reads the type and the text of the exception (`what()`). It only records them when they have ended, as code that just reads the stack asks the same question. [Exceptions](./objc.md#exceptions) says how frooky notices the end.

- **A call at the start of a function (x86_64)** has the same problem. Frida has moved these instructions, so the call returns to the moved ones, for which there is no module either.
- **Frida has no function that gives its running calls.** So before the first native hook, frooky calls two hooked functions of its own, and looks in memory where Frida keeps these calls. If a new version of Frida changes this, frooky logs a warning, and exceptions end the app as described.
- **Nothing on the stack of the app changes.** So a function that catches the exception itself still returns to its hook.
- **Not tested:** libraries with the older C++ runtime of GCC (`libgcc`).

**Sources:** [`interceptorWorkarounds.ts`](../../frooky/agent/src/shared/gum/interceptorWorkarounds.ts) (the workaround, as Issue 1), [`cppException.ts`](../../frooky/agent/src/shared/native/cppException.ts) (the type and the text of an exception), [`unwoundCalls.ts`](../../frooky/agent/src/shared/hook/unwoundCalls.ts) (the calls that an exception leaves)

## Stack Traces

A stack walk runs on the thread of the app, in the middle of the hooked call. In a few calls, it can crash the app or make it hang. frooky could record no stack traces until the app has started, but the calls before that are often the interesting ones.

Instead, it checks each call that needs a stack trace, and only leaves out the frames that are unsafe in this call. The example [`03_stack_traces_while_loading.yaml`](../examples/android/native/08_early_hooking/03_stack_traces_while_loading.yaml) records stack traces inside the linker and in `JNI_OnLoad`.

### Unsafe Calls

frooky checks these cases from top to bottom. The first one that fits decides [which frames are missing](../stack-traces.md#skipped-stack-traces):

| Case                          | Why a walk is unsafe                                                                                                                                                                                                                     | How frooky notices it                                                                            |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `signal-stack`                | A signal handler has a small stack of its own, usually 32 KB. The walk can overflow it                                                                                                                                                   | It asks the system for this stack (`sigaltstack()`), and compares it with the stack pointer      |
| `linker-busy` (Android)       | Another thread loads or unloads a library, and the walk could wait for this thread forever                                                                                                                                               | It hooks the functions through which a thread enters the linker, and counts the threads in it    |
| `low-stack`                   | The thread has less than 64 KB left on its stack                                                                                                                                                                                         | It compares the stack pointer with the [end of the stack](#how-native-stack-traces-are-captured) |
| `before-ready` (Android)      | The thread may still be connecting to the Java VM, and a walk of its Java stack then crashes the app                                                                                                                                     | `targetReady` isn't reached. A Java hook has no such problem, as its thread already runs Java    |
| `critical-native` (Android)   | ART calls a `@CriticalNative` method directly, to save time, and leaves no frame for it on the Java stack. A walk would start at what is left of an older call, and crash the app. Functions that ART calls itself have the same problem | It reads the state of the thread and its last frame from ART                                     |
| `pending-exception` (Android) | The native code has thrown a Java exception and goes on. A walk creates an object, which JNI forbids meanwhile: ART ends a debuggable app, and in any other one the walk would clear the exception                                       | It asks JNI (`ExceptionCheck()`)                                                                 |

**Why a busy linker is dangerous:** two threads can wait for each other.

1. Thread A loads a library, and has the lock of the linker. A constructor of the library calls a hooked function, which waits for the JavaScript lock.
2. Thread B is in a hook, and has the JavaScript lock. Its stack walk asks the linker about the return addresses, and waits for the lock of the linker.

So as long as another thread is in the linker, frooky walks the stack in [another way](#how-native-stack-traces-are-captured), which needs no linker.

- **Thread A itself has full stack traces,** as a thread can take the lock of the linker again. `JNI_OnLoad` is safe too: ART only calls it after the linker has finished.
- **The hooks that count the threads can't cause this deadlock.** They are on functions that run before the linker takes its lock.
- **The linker itself calls no hooked function,** as it has its own copies of e.g. `openat` and `mmap`. So a thread in the linker only waits for JavaScript in the constructors and destructors of a library, and when Frida reports a new module.

**On iOS,** dyld has such a lock too, but there is no `linker-busy`. The stack walk only follows the frame pointers on the stack. The names of the frames come from CoreSymbolication, a library of iOS that Frida loads when it is needed. This can wait for dyld, but Frida gives up the JavaScript lock meanwhile, so the other thread can go on.

**The checks only cover the known cases.** So frooky still warns about stack traces on functions such as `read` or `malloc`. One rare case has no workaround: the [deadlock on iOS](#known-deadlock-on-ios) below.

**Sources:** [`unsafeContext.ts`](../../frooky/agent/src/shared/gum/unsafeContext.ts) (the checks of all platforms: start at `detectUnsafeContext()`), [`androidStackTrace.ts`](../../frooky/agent/src/android/androidStackTrace.ts) (`critical-native` and `pending-exception`)

#### Known Deadlock on iOS

The app can freeze if frooky looks up the name of a function, for `nativeStackTrace` or for the report of `-v`, while another thread loads a library:

1. Frida prepares the search for names, and holds a lock of its own meanwhile (`gum_try_obtain_symbolicator()` in `gumsymbolutil-darwin.c`). CoreSymbolication then waits for dyld.
2. The other thread is in `dlopen()`. Frida wants to tell the search about the new library there, and waits for the same lock.

This isn't limited to the first search, as Frida prepares it again, e.g. after a library was unloaded.

It is rare: it was seen once, in the iOS Simulator with Frida 17.32.1. frooky has no workaround for it. Restart the app if it happens.

### How Native Stack Traces Are Captured

Frida has two backtracers for native frames:

| Backtracer | How it finds the frames                                                                                                 | When frooky uses it                                                                                                 |
| ---------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Accurate   | It follows the real chain of calls: on Android by the unwind information of each function, on iOS by the frame pointers | On Android x86_64 and on iOS                                                                                        |
| Fuzzy      | It searches the stack for values that look like return addresses, so some frames can be wrong                           | On Android ARM64, at `linker-busy`, and if the accurate one finds no frame, e.g. in code without unwind information |

- **On Android ARM64,** the accurate one crashes the app (`SIGSEGV`) since Frida 17.24.0, in code that ART has compiled in advance (`.oat` files) if it has no unwind information.
- **At `linker-busy`,** only the accurate one needs the linker. frooky checks this again right before the walk: it reads the Java stack first, which gives up the JavaScript lock, and another thread can enter the linker meanwhile.
- **The name of a frame** is looked up for the byte before the return address. After a call that never returns, e.g. of `exit()`, the return address can already belong to the next function.
- **On Android, frooky finds the name itself.** With the first address in a module, it reads the functions of this module, also those that it doesn't export, and sorts them by address. `DebugSymbol.fromAddress()` of Frida reads the functions of all loaded modules for that, which takes much more memory, and searches all of them for each address. On iOS, frooky uses it, as it asks CoreSymbolication there.
- **Java frames** come from a [new `Throwable`](./java.md#stack-traces). frooky looks up the Java methods for this once, at `targetReady` at the latest. Otherwise, a walk at `linker-busy` could have to load classes, and wait for the linker.
- **The end of the stack** is looked up once per thread. On Android, the system counts guard pages as stack, which nobody can use, e.g. 20 KB on Android 15 x86_64. Leaving them out takes a while, so frooky only does it if less than 320 KB seem to be left, which is rare.

**Sources:** [`nativeStackTrace.ts`](../../frooky/agent/src/shared/gum/nativeStackTrace.ts) (the native frames), [`symbolNames.ts`](../../frooky/agent/src/shared/gum/symbolNames.ts) (their names), [`androidStackTrace.ts`](../../frooky/agent/src/android/androidStackTrace.ts), [`iosStackTrace.ts`](../../frooky/agent/src/ios/iosStackTrace.ts) (which frames a call gets)

## Caching

Besides the [shared caches](./README.md#caching), frooky keeps:

| What                                                         | For how long                                                |
| ------------------------------------------------------------ | ----------------------------------------------------------- |
| The exports of a module that is loading                      | For all hooks that wait for this module                     |
| The sections and the imports of a module                     | The session, by the path and the address of the module      |
| The functions of a module, for the names of frames (Android) | Until the module is unloaded                                |
| What the name of a C type stands for, and its form           | For all hooks with the same `types`, or for all without any |
| The address ranges of a `callerFilter`                       | Until a matching module is loaded or unloaded               |

**Sources:** [`nativeAddressResolver.ts`](../../frooky/agent/src/shared/native/hook/nativeAddressResolver.ts) (modules), [`nativeTypes.ts`](../../frooky/agent/src/shared/native/nativeTypes.ts) (types), [`nativeCallerFilter.ts`](../../frooky/agent/src/shared/gum/nativeCallerFilter.ts) (address ranges)
