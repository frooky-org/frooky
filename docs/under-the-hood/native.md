# Under the Hood: Native Hooks

How frooky hooks functions of native libraries (`module:` collections), on Android and iOS. What all hook kinds share is in [Under the Hood](./README.md), [Decoders](./decoders.md), [Events](./events.md) and [Scripts and Runtimes](./runtime.md). How to write native hooks is in [Native Hook Declaration](../native-hook-declaration.md).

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
    - [What "Early" Means](#what-early-means)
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
  - [C++ Exceptions on Android](#c-exceptions-on-android)
- [Stack Traces](#stack-traces)
  - [Unsafe Calls](#unsafe-calls)
    - [Known Deadlock on iOS](#known-deadlock-on-ios)
  - [How Native Stack Traces Are Captured](#how-native-stack-traces-are-captured)
- [Caching](#caching)

<!-- /TOC -->

## Overview

`NativeHookManager` resolves and installs native hooks on both platforms (`nativeHookKind.ts`, see [Hook Kinds per Platform](./README.md#hook-kinds-per-platform)). A native hook declaration names a module (`libc.so`, `libssl*.so`, `libsystem_kernel.dylib`) and a `symbol` or an `offset` in it; it installs one hook per function it resolves to.

frooky hooks a function with Frida's Interceptor: one listener per hooked function, no matter how many hooks and hook files declare it. The listener is one of two kinds (see [The Path of a Native Call](#the-path-of-a-native-call)):

- The **JS listener**: Frida enters the JavaScript engine for every call.
- A **`NativeFilteredListener`**: a small CModule (C code that Frida compiles in the app's process) checks the `callerFilter` and only calls into JavaScript for the calls that pass it. It is compiled once, before the first hook of a hook file is installed, and only if one of its native hooks has a `callerFilter`.

A native value is just a number or an address, so its decoder is fixed by the type the hook file declares (see [Decoders](#decoders)): unlike a Java or Objective-C object, it has no runtime type to look at.

**Sources:**

- [`nativeHookManager.ts`](../../frooky/agent/src/shared/native/hook/nativeHookManager.ts)
- [`nativeHookChecks.ts`](../../frooky/agent/src/shared/native/hook/nativeHookChecks.ts)
- [`functionListeners.ts`](../../frooky/agent/src/shared/gum/functionListeners.ts), [`nativeFilteredListener.ts`](../../frooky/agent/src/shared/gum/nativeFilteredListener.ts)

### Android and iOS

The native code is the same on both platforms. Where the platforms differ, it asks `Process.platform` (`linux` or `darwin`):

| Topic                        | Android (`linux`)                                                                         | iOS (`darwin`)                                                                                               |
| ---------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Module format                | ELF, with sections such as `.text` and `.plt`                                             | Mach-O, sections named without the segment, e.g. `__text`, `__stubs`, `__auth_stubs`, `__objc_stubs`         |
| Loader                       | Android's linker (`linker64`)                                                             | dyld; system libraries are in the dyld shared cache                                                          |
| `targetReady`                | The app's class loader exists, see [Android](./README.md#android-targetready)             | None: nothing waits, see [iOS](./README.md#ios-no-targetready)                                               |
| `installEarly: true`         | Installs before `targetReady`, see [Early Hooking](#danger-zone-early-hooking-on-android) | No effect: every hook is installed as soon as its module is found                                            |
| C library                    | `libc.so`                                                                                 | libSystem, spread over `libsystem_*.dylib`; found with `Module.findGlobalExportByName()`                     |
| Linker watch (`linker-busy`) | `__loader_dlopen`, `__loader_android_dlopen_ext`, `__loader_dlclose` hooked               | Not needed: no stack walk waits for dyld's lock while holding the agent's, see [Unsafe Calls](#unsafe-calls) |
| Stack bounds (`low-stack`)   | `pthread_getattr_np()`, without the guard pages                                           | `pthread_get_stackaddr_np()` and `pthread_get_stacksize_np()`                                                |
| Java frames                  | From `targetReady` on                                                                     | None                                                                                                         |
| `errno`, `fd`, constants     | Linux values, `readlink("/proc/self/fd/<fd>")`                                            | XNU values, `fcntl(F_GETPATH)`                                                                               |
| Blocked functions            | The [blocked native functions](#danger-zone-blocked-native-functions) of `libc.so`        | The same without the Android-only ones, in `libSystem.B.dylib` and `libsystem_*.dylib`. Not measured         |
| Calls a hook sees ¹          | All                                                                                       | All; on an iPhone without a jailbreak only those of the app ¹                                                |

¹ On an iPhone without a jailbreak, a hook only sees the calls through an import of a binary prepared with `gum-graft`. Attaching succeeds for any function of iOS there, so `unrecordableHooks()` in [`appImports.ts`](../../frooky/agent/src/ios/appImports.ts) compares the hooked functions with these imports and `FrookyAgent` warns.

Objective-C and Swift methods are native code too: the Objective-C and Swift hook managers reuse the native pieces, i.e. `NativeCallerFilter`, `FunctionListeners`, the native stack trace and `detectUnsafeContext()`, and the Objective-C hook manager the native decoders for C values.

## Life of a Hook

```mermaid
flowchart LR
    decl(( )) -->|module| loaded{"loaded?"}
    loaded -->|yes| found(["found"])
    loaded -->|no| watch["NativeModuleWatcher:<br/>wait for it to load"]
    watch -->|loaded by<br/>targetReady| found
    watch -->|not loaded by<br/>targetReady| wait(["waiting"])
    wait -->|the app loads it| found
    pat(( )) -->|wildcard pattern| match["match the loaded modules,<br/>then each one that loads"]
    match -->|a match by<br/>targetReady| found
    match -->|no match by<br/>targetReady| wait
    found --> sym["symbol in the exports,<br/>or base + offset"]
    sym -->|exists| hooks(["one hook per function"])
    sym -->|missing| nf(["not found"])
```

### Resolve the Module

`NativeHookManager.resolveHooks()` looks each module up once, for [all declarations that name it](./README.md#resolutions-right-away-or-later).

A **module**, e.g. `libc.so` or `libnative-lib.so`, is looked up:

1. In the loaded modules with `Process.findModuleByName()`. The system libraries, e.g. `libc.so`, are found right away.
2. Otherwise `NativeModuleWatcher` waits for a module with this name or path (`whenLoaded()`). It subscribes to `ModuleRegistry.onLoadSync()`, which attaches one `Process.attachModuleObserver()` for the whole agent. Its `onAdded` callback runs on the thread that loads the module, inside the linker (Android) or dyld (iOS), before the module's constructors and, on Android, `JNI_OnLoad` run.
3. At `targetReady`, frooky doesn't look again, it only checks whether the observer has seen the module. If not, the declaration is `waiting` until it loads.

**Several modules with the same name** can be loaded, e.g. the system's `libcrypto.so` and one that the app ships, see [Modules With the Same Name](../native-hook-declaration.md#modules-with-the-same-name):

- **A `symbol`** is hooked in each of them that defines it, also in those that load later (`watchForSameName()`).
- **An `offset`** only fits one of them, so it is hooked in the first one that is found. If several are loaded by then, frooky warns and names the path of that one.

A **wildcard pattern**, e.g. `libssl*.so`, can match several modules. `resolveModulePatterns()` searches the loaded modules first. For the rest of the session, `NativeModuleWatcher.whenEachLoaded()` then checks each module while it loads, and the hooks of later matches are added to the same declaration. A pattern without a match by `targetReady` is `waiting` until its first match.

- **Loaded modules:** `loadedModuleFunctions()` asks Frida's `ApiResolver("module")`, which searches the exports of all modules in C instead of reading each module's exports in JavaScript. All patterns of a hook file share one `ApiResolver`, as each new one lists the modules again. Its patterns also match the path and take `?` as a wildcard, so frooky checks each name again. A pattern with `?`, `!` or `/` reads the exports of each matching module (`ModuleRegistry.modules()`) instead.
- **One hook per function:** `ApiResolver` lists a function that several matching modules export only once. On iOS, where a library can re-export the functions of another, e.g. `libSystem.B.dylib` those of `libcommonCrypto.dylib`, frooky hooks it as a function of the module whose code it is, if that one matches too.

As soon as the module is found, frooky resolves the [symbol or offset](#resolve-the-symbol-or-offset) in it, in the same callback: for a module that loads later, on the app's thread, before the app runs its code. That's also true for a hook that is then only installed at `targetReady`, so a misspelled name fails right away.

`ModuleRegistry` keeps its single observer for the rest of the session, because re-attaching replays `onAdded()` for every loaded module. It runs its callbacks in a fixed order:

1. Update the map of loaded modules.
2. Update the ranges of each `NativeCallerFilter`, see [Keeping the Module Ranges Current](#keeping-the-module-ranges-current).
3. Install the hooks that wait in `NativeModuleWatcher`.
4. Schedule the lookups of Objective-C and Swift types on iOS, which wait until their classes are registered.

**Sources:**

- [`nativeHookManager.ts`](../../frooky/agent/src/shared/native/hook/nativeHookManager.ts) (`resolveHooks()`, `resolveModulePatterns()`)
- [`nativeModuleWatcher.ts`](../../frooky/agent/src/shared/native/nativeModuleWatcher.ts) (`whenLoaded()`, `whenEachLoaded()`)
- [`moduleRegistry.ts`](../../frooky/agent/src/shared/gum/moduleRegistry.ts) (`ModuleRegistry`)

### Resolve the Symbol or Offset

A **native function** is resolved by `resolveNativeHook()`:

1. **A `symbol`** is looked up by `resolveSymbol()` in the module's exported (dynamic) symbols:
   - **In a loaded module**, with `findExportByName()`. It searches like `dlsym()`, so it also finds the functions of the libraries that the module links, e.g. libc's `malloc` from `libcutils.so`.
   - **In a module that is loading**, in its exports (`enumerateExports()`, read once per module). `findExportByName()` and `enumerateImports()` make Android's linker abort the process while it loads the module.
   - **An address outside the module** is skipped with a warning that names the library that defines the function, see [Functions From Other Libraries](../native-hook-declaration.md#functions-from-other-libraries). So a hook resolves the same in a loaded module and in one that is loading, where the warning only says that the symbol doesn't exist.
   - **An exported variable**, e.g. a global, is skipped as well: the Interceptor would overwrite its data.
2. **An `offset`** is resolved by `resolveModuleOffset()` as `module.base + offset`. frooky only hooks an address that is:
   - inside the module and behind its file header (the ELF header on Android, the Mach-O header on iOS),
   - in a code section: `.text`, `.plt`, `.init` or `.fini` (ELF), or `__text`, `__stubs`, `__auth_stubs`, `__stub_helper` or `__objc_stubs` (Mach-O). On Android, an executable address is enough in a library without section headers.

   Otherwise frooky skips the hook with a warning. An offset from another build of the library, for example, can point into data, which the Interceptor would overwrite, and the app would crash.

A symbol or offset that doesn't resolve is logged as a warning, and the declaration is `not found`.

**Source:**

- [`nativeAddressResolver.ts`](../../frooky/agent/src/shared/native/hook/nativeAddressResolver.ts) (`resolveNativeHook()`, `resolveSymbol()`, `resolveModuleOffset()`, `moduleExports()`)

### Install the Hook

`installHooks()` installs each hook (`createCallbacks()`):

1. **Decoders:** it resolves those of the parameters and of the return value, see [Decoders](#decoders).
2. **Arguments:** it plans where each one is, e.g. which `float` and `double` parameters are in FP registers, see [Capture](#capture).
3. **Filter:** it creates a `NativeCallerFilter` if the hook has a `callerFilter`.
4. **Listener:** it adds the hook to the function's listener. The first hook of a function attaches the listener. frooky swaps it if the hooks later need the other kind, see [Which Listener a Function Gets](#which-listener-a-function-gets).

The manager's `HookedCodeIndex` keeps the hooked modules and the patched bytes for the [crash reporter](./events.md#crash-reporter).

Unhooking removes the hook from its function's listener, and detaches the listener once no hook is left on the function. Where code signing is `required`, as on an iPhone without a jailbreak, frooky keeps the last listener, as detaching it can crash the app, see [Keeping Hooks Current](./README.md#keeping-hooks-current).

### Timing on Android

When a hook is installed decides which calls it can record: a call made before its hook is installed is missed. On iOS, nothing waits, see [Timing on iOS](#timing-on-ios). On Android, a spawned app goes through three stages:

1. **Paused at spawn:** Frida has started the process suspended. The agent loads the hook files, and none of the app's code runs.
2. **Resumed:** the host has resumed the app and the process starts up, but `targetReady` hasn't resolved yet. The linker can already load libraries.
3. **`targetReady`:** the app's class loader exists and the app's own code is about to run. From here on, the app runs normally.

When attaching, the app is already in stage 3. What can be hooked in each stage:

| Stage                  |                                                  Native hooks                                                   |                               Java hooks                               |                     Stack traces                      |
| ---------------------- | :-------------------------------------------------------------------------------------------------------------: | :--------------------------------------------------------------------: | :---------------------------------------------------: |
| **1. Paused at spawn** |            ⚠️<br>Only with `installEarly: true`, on modules that are already loaded (e.g. `libc.so`)            | ✅<br>Classes of the default class loader (e.g. `javax.crypto.Cipher`) | ⚠️<br>No Java frames in native hooks (`before-ready`) |
| **2. Resumed**         | ⚠️<br>Only with `installEarly: true`, in the linker while a module loads, before `.init_array` and `JNI_OnLoad` |                   ⏳<br>App classes stay `resolving`                   | ⚠️<br>No Java frames in native hooks (`before-ready`) |
| **3. `targetReady`**   |                            ✅<br>Every waiting hook on a loaded module is installed                             |       ✅<br>App classes are looked up in the app's class loaders       |                 ✅<br>Java and native                 |

In every stage, frooky skips the stack trace of a call it detects as unsafe, see [Stack Traces](#stack-traces).

### Safe Default on Android: Wait for `targetReady`

On Android, native hooks wait for `targetReady` by default, as hooks during startup can deadlock the app, see [Danger Zone: Early Hooking on Android](#danger-zone-early-hooking-on-android).

A native hook without `installEarly: true` is resolved as soon as its module is found, and installed once both its module is found and `targetReady` has resolved, whichever comes later:

| Module loaded in                                            | Resolved                                           | Installed                                                                                             |
| ----------------------------------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| **1. Paused at spawn**, i.e. already loaded, e.g. `libc.so` | 1. Paused at spawn, right away                     | 3. `targetReady`                                                                                      |
| **2. Resumed**                                              | 2. Resumed, inside the linker while it loads       | 3. `targetReady`; the module's constructors and `JNI_OnLoad` run unhooked, and frooky warns about it  |
| **3. `targetReady`**                                        | 3. `targetReady`, inside the linker while it loads | 3. `targetReady`, right then inside the linker, before the module's constructors and `JNI_OnLoad` run |

When attaching, the app is already in stage 3, so every native hook is installed as soon as its module is found.

Java hooks don't wait: a class of the default class loader is hooked in stage 1, an app class in stage 3 at `targetReady`, or later while a new class loader that has it is created, see [Java Hooks: Timing](./java.md#timing).

**Source:**

- [`nativeHookManager.ts`](../../frooky/agent/src/shared/native/hook/nativeHookManager.ts) (`resolveInLoadedModules()`, `installWhileLoading()`)

### Danger Zone: Early Hooking on Android

"Early" means before `targetReady` resolves: stages 1 and 2 of [Timing on Android](#timing-on-android). Of the native hooks, only those with `installEarly: true` are installed there.

The diagram shows the startup of a spawned app (`-f`), and when the app's native libraries (`lib*.so`) load at the earliest:

```mermaid
sequenceDiagram
    autonumber
    participant Host as frooky host<br/>(CLI)
    participant Agent as frooky agent<br/>(Injected in app)
    participant App as App Process<br/>(Android Runtime)

    Note over Host,App: Stage 1: Paused at spawn
    Host->>App: Spawn suspended & inject agent
    Agent->>App: Install the hooks of stage 1 & queue Java.perform()

    Note over Host,App: Stage 2: Resumed
    Host->>App: resume()
    App->>App: The Android runtime starts
    App->>App: BIND_APPLICATION creates PathClassLoader and the app's AppComponentFactory<br/>(its code and libraries run before targetReady: only installEarly: true hooks record them)

    Note over Host,App: Stage 3: targetReady
    App->>Agent: The Java.perform() callback runs, targetReady resolves
    Agent->>App: Install the waiting hooks, the module watcher is ready<br/>(the main thread waits for it before LoadedApk.makeApplication())
    App->>App: LoadedApk.makeApplication() loads the app's Application class
    Note over App: Earliest load in most apps: the static initializer<br/>(Application.<clinit>) calls System.loadLibrary("app")
    App->>Agent: dlopen("libapp.so") runs the linker hook
    Agent->>App: Install the native hooks inside the linker,<br/>before the .init_array constructors and JNI_OnLoad run
    App->>App: The linker runs the .init_array constructors (hooked)
    App->>App: ART runs JNI_OnLoad (hooked)
    App->>App: attachBaseContext() → ContentProvider.onCreate() → Application.onCreate()
    App->>App: The main thread enters Looper.loop() → Activity.onCreate()
```

#### What "Early" Means

In stages 1 and 2, only some hooks can be installed, see the table in [Timing on Android](#timing-on-android). The reasons:

1. **Stage 1, paused at spawn:** the process is paused right after the fork from Zygote. None of the app's code has run, and `ActivityThread.main()` hasn't started. The libraries that Zygote preloaded, e.g. `libc.so` and `libcrypto.so`, can be hooked. App classes can't be resolved yet, as the app's `PathClassLoader` doesn't exist.
2. **Stage 2, resumed:** the Android runtime initializes and enters `ActivityThread.main()`. `NativeModuleWatcher` sees a library that is loaded with `dlopen()` in this stage, so its hooks can be installed inside the linker, before its constructors and `JNI_OnLoad` run.

#### Where Native Libraries (`lib*.so`) Are Loaded Earliest

The native libraries of an APK (`lib/<abi>/lib*.so`) don't load before `targetReady` in a usual startup, with one exception, the app's component factory:

- In **stage 1**, only the system libraries that Zygote preloaded (`libc.so`, `libart.so`) are in memory.
- In **stage 2**, only code of the Android framework (`RuntimeInit`, `ActivityThread`) runs, until Android creates the app's `LoadedApk` and `PathClassLoader`, and with them the component factory.
- **Stage 3** starts when the `Java.perform()` callback runs, as soon as `LoadedApk` and `PathClassLoader` exist. The app's main thread is held back until the hooks that waited for `targetReady` are installed, so this is always before the app's `Application` class is loaded.

Where an app's native libraries load, from the earliest:

1. **The app's `AppComponentFactory` (stage 2, before `targetReady`):**
   If the manifest declares one (`android:appComponentFactory`), Android creates it together with the `PathClassLoader`, before the `Java.perform()` callback runs. If its static initializer or constructor loads a library, the library's `.init_array` constructors and `JNI_OnLoad` run before `targetReady`.

   This is the only app code that needs `installEarly: true`. Without it, the hooks on that library and on e.g. `libc.so` are installed at `targetReady`, after this code ran. See [`04_before_target_ready.yaml`](../examples/android/native/08_early_hooking/04_before_target_ready.yaml).

2. **`Application.<clinit>` (stage 3), the earliest in most apps:**
   Right after `targetReady`, Android calls `LoadedApk.makeApplication()`, which loads the app's `Application` class and runs its static initializer, if it has one (`static { System.loadLibrary("foo"); }`). As `targetReady` has resolved, frooky's module watcher sees the `dlopen("libfoo.so")` inside the linker. It installs the native hooks before the library's `.init_array` constructors and `JNI_OnLoad` run.
3. **`Application.attachBaseContext()`:**
   Called right after the static initializer, often used by security SDKs or unpackers to load native code.
4. **`ContentProvider.<clinit>` / `onCreate()`:**
   Android initializes the declared `ContentProvider` components before `Application.onCreate()`. Many third-party analytics and security SDKs use a provider of their own to load native libraries early.
5. **`Application.onCreate()` and `Activity.onCreate()`:**
   The usual initialization of an app.

**Why early hooking is dangerous:** before `targetReady`, ART starts its runtime threads, sets up signal chains and initializes binder.

- **Deadlocks:** Interceptor hooks on high-frequency libc functions (`read`, `close`, `malloc`) without a `callerFilter` run on these threads too. They can deadlock the process or cause an Application Not Responding (ANR) timeout.
- **No Java frames:** stack walks can't safely capture them (`before-ready`), as threads are still attaching to the Java VM.

#### Installing While a Module Loads

```mermaid
sequenceDiagram
    autonumber
    participant FA as FrookyAgent
    participant NM as NativeHookManager
    participant MO as NativeModuleWatcher
    participant LK as Linker (app thread)

    FA->>NM: resolveHooks(native declarations with installEarly: true)

    alt module already loaded (e.g. libc.so): stage 1
        NM->>NM: resolve the symbol or offset
        NM-->>FA: hooks
        FA->>NM: registerHooks(): Interceptor attached,<br/>before the app is resumed
    else module not loaded yet: stage 2
        NM->>MO: whenLoaded(module)<br/>(module observer attached once)
        LK->>MO: later: onAdded(module), on the loading thread,<br/>before its constructors and JNI_OnLoad run
        MO->>NM: installWhileLoading(): resolve the symbol<br/>or offset (from the exports)
        NM->>NM: registerHooks() now, inside the linker
        MO->>MO: waitUntilCommitted()
        Note over LK: constructors and JNI_OnLoad run hooked
        NM-->>FA: hooks
        FA->>NM: registerHooks(): already installed, counted
    end
```

`installEarly: true` skips the wait for `targetReady`, see [Hook Installation Timing](../hook-installation-timing.md) for when to use it. When attaching, the app is already past `targetReady`, so `installEarly` changes nothing.

Stage 2 relies on Frida's module observer (`Process.attachModuleObserver()`), which calls back on the loading thread for every module the linker loads:

- **Waiting hooks** are registered under the module name or path that they declare (`whenLoaded()`). `NativeModuleWatcher` only subscribes to `onLoadSync()` while hooks wait for modules.
- **When the module loads**, the callback removes its waiting hooks and resolves the symbol or offset of each. With `installEarly: true` or after `targetReady`, it installs them right there (`installWhileLoading()`).
- **Before it returns**, it waits until Frida has committed the new hooks (`waitUntilCommitted()`), see below.
- **Calls on the loading thread** that the new hooks record until `dlopen()` returns, e.g. from the module's constructors, get full stack traces, as the thread holds the linker's lock itself.
- **Calls on other threads** only get native frames of the fuzzy backtracer meanwhile (`linker-busy`), as it doesn't need that lock, see [Stack Traces](#stack-traces).

**Why frooky waits for the commit:** Frida commits Interceptor changes only once no other thread is in a hook callback, of frooky or of a `-l` script. A thread that entered one at that moment would delay the commit until after the module's constructors ran, and their calls would be missed.

So the callback gives up the JS lock in 1ms steps until the code of the hooked functions is patched. It waits up to 1s, and logs a warning if that isn't enough.

The normalization step logs two things:

- **A warning** for an `installEarly: true` hook on a high-frequency function of `libc.so`, e.g. `read`, `close` or `malloc`, without a `callerFilter` or with a `not` filter: it can deadlock the app or make it stop responding (ANR) during startup. Android only.
- **A note** (with `-v`) for a hook with `installEarly: true` and `javaStackTrace: true`: it gets no Java frames before `targetReady`. Android only.

On both platforms, it also warns about stack traces on these functions, on iOS in `libSystem.B.dylib` or a `libsystem_*.dylib`, e.g. `libsystem_kernel.dylib!read`, see [Unsafe Calls](#unsafe-calls).

**Sources:**

- [`nativeHookManager.ts`](../../frooky/agent/src/shared/native/hook/nativeHookManager.ts) (`installEarly`, `installWhileLoading()`)
- [`nativeModuleWatcher.ts`](../../frooky/agent/src/shared/native/nativeModuleWatcher.ts) (`whenLoaded()`, `waitUntilCommitted()`)
- [`moduleRegistry.ts`](../../frooky/agent/src/shared/gum/moduleRegistry.ts) (`onLoadSync()`)
- [`nativeHookChecks.ts`](../../frooky/agent/src/shared/native/hook/nativeHookChecks.ts) (`warnOnHighFrequencyLibcHook()`, `noteEarlyPlatformStackTrace()`)
- [`Process.attachModuleObserver()`](https://frida.re/docs/javascript-api/#process) (Frida's module observer)

### Timing on iOS

iOS has no `targetReady` (see [iOS](./README.md#ios-no-targetready)), so there are no stages and nothing waits:

- A hook on a module that is already loaded, e.g. `libsystem_kernel.dylib`, or the app's main executable, is installed before `loadFrookyConfigs` returns, i.e. before a spawned app is resumed.
- A hook on a module that loads later, e.g. an embedded framework, is installed by the same module observer as on Android, inside dyld's callback on the loading thread, before the module's initializers run. `waitUntilCommitted()` works the same.
- `installEarly: true` has no effect, and there is no protection against hooks during startup: a hook on a high-frequency function runs from the first call after the resume.

## Filters

### Caller Filters

A `callerFilter` of a native hook is matched against the names of the loaded modules. frooky turns the matching modules into address ranges, sorted by address, see [Keeping the Module Ranges Current](#keeping-the-module-ranges-current). It compares the return address of each call with them, with a binary search in JavaScript and one range after the other in C.

The return address is read when the function is entered. It is what `bl` stores in the link register on arm64, or `call` pushes onto the stack on x86_64. This needs no stack walk, so the filter is also checked in calls in which stack traces are skipped, e.g. on an alternate signal stack (`signal-stack`) or near the end of a thread's stack (`low-stack`).

The return address is that of the direct caller only: a call from `libapp.so` through a wrapper in `libc++.so` has `libc++.so` as its caller. See [Filter by Caller](../event-filters.md#filter-by-caller) for examples and pitfalls.

**Sources:**

- [`nativeCallerFilter.ts`](../../frooky/agent/src/shared/gum/nativeCallerFilter.ts) (native `callerFilter` and its ranges)
- [`nativeFilteredListener.ts`](../../frooky/agent/src/shared/gum/nativeFilteredListener.ts) (`callerFilter` in native code)
- [`functionListeners.ts`](../../frooky/agent/src/shared/gum/functionListeners.ts) (which listener a function gets)

### The Path of a Native Call

```mermaid
flowchart TD
    call(["App thread calls a hooked function,<br/>e.g. malloc"]) --> icpt["Frida Interceptor"]
    icpt --> kind{"Listener of<br/>the function?"}

    kind -->|NativeFilteredListener| cmod["CModule on_enter:<br/>return address inside a<br/>matching module?"]
    cmod -->|no| cdrop["filtered++<br/>no JavaScript runs"]
    cmod -->|yes| cb["NativeCallback into JavaScript<br/>with the arguments, return address,<br/>a stack address and the address<br/>of the call's registers"]

    kind -->|JS listener| jsenter["JS onEnter:<br/>this.returnAddress, then<br/>passesAnyCallerFilter()"]
    jsenter -->|no| jsdrop["countFilteredCall()<br/>for every hook"]
    jsenter -->|yes| hooks

    cb --> hooks["each hook's enter() checks<br/>its own callerFilter again"]
    hooks --> recorded(["recorded by the matching hooks,<br/>see Capture"])
    cdrop --> orig(["the function runs, nothing recorded"])
    jsdrop --> orig
```

A function can have several hooks, e.g. from two hook files, with different filters. The listener lets a call through if any hook's filter matches it. Each hook's `enter()` then checks its own `callerFilter` again, so each hook records only its own calls.

Between `onEnter` and `onLeave`, the JS listener keeps a call's state on Frida's invocation context (`this`). The `NativeFilteredListener` stores a call ID in the Interceptor's per-call data instead, and JavaScript keeps the state in a map by that ID. A call with an ID of 0 never calls into JavaScript on leave.

### Which Listener a Function Gets

A call that the `NativeFilteredListener` passes on reaches JavaScript through a `NativeCallback`, not through the Interceptor, so `this.context` in it is the callback's own frame, not the hooked call's. frooky reads the registers of the call in another way:

- **The CModule passes their address on**, on enter and on leave: the Interceptor's `GumCpuContext`, which is on the stack until the callback returns.
- **`cpuContextAt()` reads them on arm64**, by the names of Frida's `CpuContext` (`x0`-`x28`, `fp`, `lr`, `sp`, `pc`, `q`/`d`/`s` of each vector register), from offsets that the CModule computes.
- **That is enough** for `float` and `double` values on arm64 and for [Objective-C](./objc.md#caller-filters) hooks, but not for a stack walk, which needs Frida's own `CpuContext`.

So a function only gets the `NativeFilteredListener` if all of its hooks fulfill these conditions, else the JS listener:

| All hooks of the function...                        | Why                                                                                                                       |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| have a `callerFilter`                               | a hook without one records every call, which has to enter JavaScript anyway                                               |
| don't record native stack traces                    | the stack walk starts at the call's registers; from the callback, Frida's own frames are in the way                       |
| set no values ([`set`](../set-values.md))           | the CModule passes copies of the arguments and the return value, so writing them changes nothing                          |
| read no `float` or `double` values, or run on arm64 | they are in the FP registers, which the CModule passes on and `cpuContextAt()` reads on arm64; on x86_64 JS reads Frida's |
| read at most 16 integer/pointer arguments           | the CModule passes up to 16 arguments on                                                                                  |

Java stack traces (`javaStackTrace`), `argFilter`, `returnFilter`, `out` params, `errno` and the [checks for unsafe calls](#unsafe-calls) work on both listeners. For the stack checks, the CModule passes an address on the calling thread's stack.

When hooks are added or removed, frooky checks the rules again and swaps the listener if needed, e.g. to the JS listener while a second hook file adds a hook with `nativeStackTrace: true` to the same function, and back once it's removed. With `-vv`, frooky logs which listener a function got and why:

```text
DEBUG  Caller filter on libc.so!malloc: checked in JS, as a hook records native stack traces
DEBUG  Caller filter on libc.so!free: checked in native code
```

If the CModule can't be compiled, as on an iPhone without a jailbreak, every function gets the JS listener, see [Compiled C Code](./runtime.md#compiled-c-code). The hook statistics (`s` key) count the calls dropped by either listener in the `Filtered` column.

### Keeping the Module Ranges Current

A native `callerFilter` matches module names, but the listener compares addresses. Each filter keeps the address ranges of the loaded modules whose names match, or with `not` the ranges between them, and updates them when a module is loaded or unloaded:

```mermaid
sequenceDiagram
    participant Linker as Linker (app thread)
    participant MO as Module observer
    participant CF as NativeCallerFilter
    participant FLs as FunctionListeners
    participant FL as NativeFilteredListener
    participant C as CModule (any thread)

    Linker->>MO: library loaded, e.g. libapp.so
    MO->>CF: addModule(): name matches the condition?
    CF->>CF: update its ranges with [base, base + size)
    CF->>FLs: onChange()
    FLs->>FL: setRanges(ranges of all hooks of the function)
    FL->>FL: write a new table: count, then start and end per module
    FL->>C: replace the table pointer (one write)
    C->>C: next call reads the new table
```

Threads in the CModule read the table without a lock. So `setRanges()` never changes a table: it writes a new one and then replaces the pointer, and a thread sees either the old or the new table. The old tables stay allocated, as a thread may still be reading one.

Before a matching module is loaded, the table is empty and every call is dropped.

The Objective-C and Swift hooks use the same `NativeCallerFilter` and its ranges. `FunctionListeners` gives an Objective-C method hooked with the Interceptor a `NativeFilteredListener` by the same rules and updates its table the same way; Swift hooks attach through `Swift.Interceptor` and check `NativeCallerFilter` in JavaScript.

### Danger Zone: Blocked Native Functions

Most risky hooks only need care, e.g. a `callerFilter` or no stack traces, and normalization warns about them. A few functions break the app however they are hooked: Frida, the JavaScript engine or the stack walker depend on them, or hooking changes what they do. A warning wouldn't help there. So frooky drops hooks on these functions (or, for `sigprocmask`, their stack traces) while it [normalizes the hook declarations](./README.md#host-validation-and-normalization), and logs a warning:

| Function                                     |  Platforms   | Why                                                                                                                                                                                                                     |
| -------------------------------------------- | :----------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pthread_getspecific`, `pthread_setspecific` | Android, iOS | Frida's Interceptor uses them itself: installing the hook hangs the app.                                                                                                                                                |
| `mmap`, `mmap64`, `munmap`                   | Android, iOS | Frida's memory allocator calls them while it holds its lock, and the hook can wait for the same lock, see below.                                                                                                        |
| `mremap`                                     |   Android    | The same. It doesn't exist on iOS.                                                                                                                                                                                      |
| `dlopen` (`libdl.so`)                        |   Android    | The linker picks the namespace by the caller's address, which the hook changes, so system libraries (e.g. graphics drivers) fail to load. iOS has no linker namespaces.                                                 |
| `memset`, `clock_gettime` under V8           | Android, iOS | V8 calls them itself while it runs a hook, which re-enters V8 and crashes the app (`SIGTRAP`).                                                                                                                          |
| `sigprocmask` (stack traces)                 |   Android    | Frida's accurate stack walker crashes the app (`SIGSEGV`) when it walks from ART's signal chain wrapper in `libsigchain.so`, where the calls come from, also after `targetReady`. A `callerFilter` needs no stack walk. |

**The functions of the allocator:** Frida calls them to get or return pages for large blocks. If the call is hooked, the hook needs memory too and waits for the lock that the allocator holds: the thread, and then the app, hangs. It takes code of Frida on a thread of the app, e.g. a Java hook, and depends on the memory in use, so it can happen late. `mprotect` can be hooked, as the allocator doesn't call it.

`findBlockedFunction()` matches the symbol, the platform (`Process.platform`) and the module, ignoring case:

- **An entry for the C library** matches `libc.so` on Android (also without `.so`). On iOS, it matches `libSystem.B.dylib` and every `libsystem_*.dylib`, e.g. `libsystem_pthread.dylib` for `pthread_getspecific` or `libsystem_platform.dylib` for `memset`. The name is enough there: a hook on a function in a module that doesn't define it is skipped anyway, see [Resolve the Symbol or Offset](#resolve-the-symbol-or-offset).
- **`dlopen`** matches `libdl.so` (also without `.so`).
- **The V8 entries** only match under V8 (`Script.runtime`).

What was measured:

- **Android:** the entries were measured on Android 15 (x86_64), those of the allocator on Android 15 and 16 (x86_64 and ARM64).
- **iOS:** not measured. The entries are those whose cause is likely the same on iOS. frooky skips them there as a precaution, and says so in the warning. Whether V8's Darwin build calls `clock_gettime` while it runs a hook is unknown.

See [Blocked Functions](../app-stability.md#blocked-functions) for the list with alternatives.

**Source:**

- [`nativeHookChecks.ts`](../../frooky/agent/src/shared/native/hook/nativeHookChecks.ts) (`BLOCKED_FUNCTIONS`, `findBlockedFunction()`, `applyBlockedFunctions()`)

## Decoders

Native hooks share [the way to a decoder](./decoders.md) with all other hooks. A native value is just a number or an address, with no type at runtime. So its decoder only depends on the declared type, and is chosen when the hook is installed.

`CTypes` says what a type means. `namesOf()` follows a name to what it stands for, step by step, e.g. from `GLenum *` to `unsigned int *`, and `shapeOf()` says what is at the end:

| Shape     | E.g.                                                 | `nativeDecodingRules.ts` shows                                                                                           |
| --------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `value`   | `int`, `size_t`, `jint`                              | The number, from the bits of the register or from memory                                                                 |
| `pointer` | `char *`, `int *`, `struct stat *`                   | What it points to: text, bytes, the elements of a `slice`, or one value of its type                                      |
| `array`   | `char[12]`, `int[2][3]`                              | The same, with the length that the type has                                                                              |
| `struct`  | `struct point`, only behind a pointer or in a struct | Its fields, see [Structs](#structs)                                                                                      |
| `object`  | `jstring`, `CFStringRef`                             | The text or bytes of a `jstring` or `jbyteArray`, the address of another JNI reference, or the object of Core Foundation |
| `unknown` | `foo_t`                                              | Its bits as hex. A parameter of such a type skips the hook                                                               |

- **A name comes from** `types` of the hook file or, if it isn't there, from the [registry](./decoders.md#registries) of the platform: `pid_t` and the [known structs](#structs) on both, `jint` on Android, `NSInteger` and the names of enums on iOS.
- **What only one platform has** is passed in with its registry, so the native code imports neither platform: the tables of functions, structs and constants, and the code that reads an `object` (`jniReferences.ts`, `coreFoundation.ts`).
- **The type of the register** (`cTypeOf()`) is that at the end of the names. Everything that reads the value, i.e. the registers (`planArgSlots()`), `errno` and the decoder, uses it, and only the event shows the declared name.

`types` of the hook file are prepared once, when the hook declarations are normalized (`hookFileTypes.ts`):

- Structs in C text are parsed, and structs without a layout are left out with a warning.
- A hook with a name that is still unknown is skipped (`skipHooksWithUnknownTypes()`).
- Each parameter only carries the entries that it needs, so a change of `types` in [watch mode](../cli.md#watch-mode) only installs the hooks again that use it.

**Sources:**

- [`nativeTypes.ts`](../../frooky/agent/src/shared/native/nativeTypes.ts) (`CTypes`), [`nativeFridaType.ts`](../../frooky/agent/src/shared/native/decoders/helpers/nativeFridaType.ts) (the basic types)
- [`nativeDecoderResolver.ts`](../../frooky/agent/src/shared/native/decoders/framework/nativeDecoderResolver.ts), [`nativeDecodingRules.ts`](../../frooky/agent/src/shared/native/decoders/framework/nativeDecodingRules.ts), [`nativeMemory.ts`](../../frooky/agent/src/shared/native/decoders/helpers/nativeMemory.ts), [`nativeValueConverter.ts`](../../frooky/agent/src/shared/native/decoders/framework/nativeValueConverter.ts), [`cMemory.ts`](../../frooky/agent/src/shared/native/decoders/helpers/cMemory.ts)
- [`nativeRegistry.ts`](../../frooky/agent/src/shared/native/decoders/framework/nativeRegistry.ts) (what a registry has), [`androidNativeRegistry.ts`](../../frooky/agent/src/android/native/decoders/framework/androidNativeRegistry.ts), [`iosNativeRegistry.ts`](../../frooky/agent/src/ios/native/decoders/framework/iosNativeRegistry.ts)
- [`hookFileTypes.ts`](../../frooky/agent/src/shared/native/hookFileTypes.ts) (`types` of a hook file), [`cStructText.ts`](../../frooky/agent/src/shared/native/cStructText.ts)

### Known Functions

If the module and symbol of a hook are in the table of [known functions](../native-hook-declaration.md#known-functions), the `params` or `returns` that the hook leaves out come from that table, as if they were in the hook file. Any other function has to be declared: a compiled C function has no types that frooky could read, and guessing them from the registers would be wrong too often.

The tables are static parts of the agent, [`androidKnownFunctions.generated.ts`](../../frooky/agent/src/android/native/decoders/framework/androidKnownFunctions.generated.ts) and [`iosKnownFunctions.generated.ts`](../../frooky/agent/src/ios/native/decoders/framework/iosKnownFunctions.generated.ts), so frooky needs no SDK and no network for them. `scripts/generate_android_sdk_tables.py` and `scripts/generate_ios_sdk_tables.py` generate them from two sources:

- **C headers**, parsed by the clang of the SDK, have the types and the values of the constants. The table keeps the name of a type as in the header, e.g. `socklen_t`, and has what it stands for next to the functions.
- **The files in [`scripts/native_functions/`](../../scripts/native_functions)** have what headers don't say: the names of the parameters, which one is an output, which one is the length of which buffer, and which decoder fits.

| File               | Functions                                                                    | Headers                                                                                                          |
| ------------------ | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `platform.yaml`    | The public API of Android and iOS, and `ptrace` of iOS                       | The NDK's and the iOS SDK's. `ptrace.h` is downloaded from Apple's open source, since the iOS SDK leaves it out. |
| `third_party.yaml` | BoringSSL (and OpenSSL) and SQLite, which both platforms ship, and SQLCipher | Those of Android's copies, and of WCDB's copy of SQLCipher, downloaded at a fixed version                        |

The functions of `platform.yaml` fit every version of Android and iOS, since the signature of a public C function can't change without breaking the apps that are already compiled. New versions only add functions. The third-party libraries don't all promise that: BoringSSL has no stable API, so only functions that OpenSSL has too are in the table.

Apps ship the third-party libraries under any file name, so their functions are known by name in every module. So only functions whose prefix no other library uses are in the table (`SSL_`, `EVP_`, `sqlite3_`), and not, for example, `SHA256` or `RAND_bytes`.

### Structs

A struct is data, a list of fields: those of [`types`](../decoders/native.md#structs) in the hook file, or of the table of [known structs](../decoders/native.md#known-structs). A name of the hook file wins. The shared `fields` decoder shows them, as it does the fields of a Java object.

- **Layout:** for a struct of a hook file, frooky places each field as a C compiler does: aligned to its size, an array to its elements and a struct to its largest field. The size of the struct is rounded up to its alignment. An `offset` or a `size` of the hook file replaces the computed one. The layout is computed once per hook, for the architecture of the process.
- **Known structs** have the type and offset of each field and the size from the headers, per architecture: [`structs.yaml`](../../scripts/native_functions/structs.yaml) lists the structs and fields, and the clang of the NDK and of the iOS SDK reports `__typeof__`, `offsetof` and `sizeof` of each. `struct stat`, for example, has other offsets on arm64 than on x86_64.
- **Fields:** a value is read from the memory of the struct and decoded by its type, as if it were a parameter, so a field has every decoder and setting that a parameter has. A `slice` takes its length from another field of the struct.
- **Limits:** each struct is one level of `maxDepth`, and a struct that points to its own type is decoded until then.

**Sources:**

- [`nativeStructs.ts`](../../frooky/agent/src/shared/native/nativeStructs.ts) (`StructLayouts`)
- [`androidKnownStructs.generated.ts`](../../frooky/agent/src/android/native/decoders/framework/androidKnownStructs.generated.ts), [`iosKnownStructs.generated.ts`](../../frooky/agent/src/ios/native/decoders/framework/iosKnownStructs.generated.ts)

### Platform-Dependent Decoders

A few decoders read values whose meaning differs between Linux (Android) and Darwin (iOS). The names of the constants come from the registry of the platform, and the system calls are picked by `Process.platform`:

| Decoder          | Android (`linux`)                                                           | iOS (`darwin`)                                                                             |
| ---------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `errno`          | names from the headers of the NDK                                           | names from the headers of the iOS SDK; 1 to 34 are the same except 11 (`EAGAIN`/`EDEADLK`) |
| `fd`             | the path from `readlink("/proc/self/fd/<fd>")`; sockets as `socket:[inode]` | the path from `fcntl(fd, F_GETPATH)`; sockets have none                                    |
| socket addresses | `sa_family` is a u16 at offset 0; abstract `AF_UNIX` names                  | `sa_len` and `sa_family` are u8 at offsets 0 and 1                                         |
| constants        | per architecture (arm64, x86_64), from the headers of the NDK               | per architecture, from the headers of the iOS SDK                                          |

Another platform or architecture has none: frooky logs a warning and decodes the value as a number.

The names of `errno` and the constants of system calls are generated, like the known functions: [`system_constants.yaml`](../../scripts/native_functions/system_constants.yaml) lists the constants, and the clang of the NDK and of the iOS SDK gives their values for each architecture, as some differ, e.g. `O_DIRECTORY` between arm64 and x86_64 on Android.

**Sources:**

- [`nativeErrno.ts`](../../frooky/agent/src/shared/native/decoders/helpers/nativeErrno.ts)
- [`nativeFdDecoder.ts`](../../frooky/agent/src/shared/native/decoders/nativeFdDecoder.ts), [`fileDescriptors.ts`](../../frooky/agent/src/shared/native/decoders/helpers/fileDescriptors.ts)
- [`androidSystemConstants.generated.ts`](../../frooky/agent/src/android/native/decoders/framework/androidSystemConstants.generated.ts), [`iosSystemConstants.generated.ts`](../../frooky/agent/src/ios/native/decoders/framework/iosSystemConstants.generated.ts)

## Capture

A recorded call of a native hook goes through the [common steps](./events.md#capture-an-event), in `enter()` and `leave()`:

- **On enter:** the `callerFilter` first, then the `in` and `inout` arguments are decoded and checked against their `argFilter`, then the stack trace is built if the hook needs one. Decoding comes before the stack trace, so an `argFilter` saves the stack walk.
- **On leave:** `errno` is read right after the call, before frooky's code (e.g. the `readlink` of `decoder: fd`) can change it. Then follow the return value, checked against the `returnFilter`, and the `out` and `inout` arguments. A hook without `returns` and without `out` or `inout` parameters records its event on enter and has no leave callback.

`planArgSlots()` plans where each argument is when the hook is installed, by the calling convention. That's why frooky must know the type of every parameter:

| Argument             | Where it is                                                         | Read from              |
| -------------------- | ------------------------------------------------------------------- | ---------------------- |
| Integer or pointer   | The first 8 integer registers (6 on x86_64)                         | Frida's `args`         |
| `float` and `double` | The first 8 FP registers                                            | The call's CPU context |
| The rest             | On the stack, in 8 bytes each. iOS packs them by their size instead | Frida's `args`         |

- **[Optional arguments](../native-hook-declaration.md#optional-arguments)** of a C function (`...`): iOS passes them on the stack, each in 8 bytes, even if registers are free. The plan doesn't cover them, as a declaration doesn't tell them from the others.
- **`out` and `inout` arguments:** the hook copies the argument pointers, as Frida's arguments are only valid in `onEnter`.

**Sources:**

- [`nativeHookManager.ts`](../../frooky/agent/src/shared/native/hook/nativeHookManager.ts) (`createCallbacks()`)
- [`nativeFloatArgs.ts`](../../frooky/agent/src/shared/gum/nativeFloatArgs.ts) (registers and stack of each argument)

### C++ Exceptions on Android

A hooked function returns to a trampoline of Frida instead of its caller. When the app throws a C++ exception, its C++ runtime walks up the stack by these addresses and finds no unwind information for the trampoline. It then ends the app with `abort()`, also if the app would have caught the exception.

Frida translates such addresses, but only for its own copy of the C++ runtime. On Android, the libraries of an app bring their own, in themselves or as `libc++_shared.so`.

`letExceptionsPassHooks()` closes this gap for all of them, as each copy asks `dl_iterate_phdr()` which module has an address:

1. **A hook of `dl_iterate_phdr()`** in C does nothing if a module has the address, which is nearly always the case.
2. **Otherwise `findCaller()` looks for the address** in the running calls that Frida keeps for this thread. It is the trampoline of a hooked function, or on x86_64 a call in the first instructions of a function, which Frida has moved.
3. **`describe()` answers with unwind information** of its own (`.eh_frame`), which leads on to the real caller.

This also shows which hooked functions an exception is about to leave. `cppExceptionOnStack()` finds the exception among the values of the unwinder on the stack, and reads its type and `what()`. As a backtrace asks for the same addresses, the call is only recorded once it has ended, in the same way as for [Objective-C](./objc.md#exceptions).

The stack of the app isn't changed, and functions that the exception doesn't leave still return to their hook.

- **Finding the running calls:** Frida has no function to read them, so two hooked functions of frooky show at startup where it keeps what is needed. If a new version of Frida changes this, frooky logs a warning and the app ends as described.
- **Not tested:** libraries built with the older C++ runtime of GCC (`libgcc`).

**Source:** [`interceptorWorkarounds.ts`](../../frooky/agent/src/shared/gum/interceptorWorkarounds.ts), [`cppException.ts`](../../frooky/agent/src/shared/native/cppException.ts), [`unwoundCalls.ts`](../../frooky/agent/src/shared/hook/unwoundCalls.ts)

## Stack Traces

A native hook captures native frames with `nativeStackTrace: true` and, on Android, Java frames with `javaStackTrace: true`.

A stack walk runs on the app's thread and stack, inside the hooked call. In some calls it can crash or hang the app, e.g. while another thread holds the linker's lock. Instead of capturing no stack traces at all until `targetReady`, frooky checks every call that needs one, and only leaves out the frames whose walk is unsafe in that call. So hooks with `installEarly: true` can record stack traces during startup.

### Unsafe Calls

```mermaid
flowchart TD
    check["detectUnsafeContext()"]
    check -->|"signal-stack"| skip["skip stack<br/>traces"]
    check -->|"linker-busy"| fallback["avoid linker lock:<br/>fuzzy backtrace"]
    check -->|"low-stack"| skip
    check -->|"before-ready"| noJava["skip Java frames<br/>(native hooks)"]
    check -->|"undefined"| safe["capture full<br/>stack trace"]
```

`detectUnsafeContext()` runs if a hook needs a stack trace, or for a Java hook a `callerFilter`. On a native hook, it only runs once the call has passed the hook's [caller filter](#caller-filters) and `argFilter`. It returns the first of these reasons, or none:

| Reason         |     Native frames     | Java frames                                                     |
| -------------- | :-------------------: | --------------------------------------------------------------- |
| `signal-stack` |         none          | none                                                            |
| `linker-busy`  | fuzzy backtracer only | yes, once the Java stack walker is initialized                  |
| `low-stack`    |         none          | none                                                            |
| `before-ready` |          yes          | in Java hooks, whose thread runs Java code; not in native hooks |

How frooky detects each reason, and why it matters:

- **`signal-stack`**: `sigaltstack()` reports that the thread runs on its alternate signal stack, or the call's stack pointer is inside it. These stacks are small, usually 32KB, and symbolizing the frames or a Java walk can overflow them.
- **`linker-busy`**: another thread is inside `dlopen()` or `dlclose()`, and this one isn't. That thread can hold the linker's lock while it waits for the agent in a hook, e.g. in a library constructor or frooky's module observer. The accurate backtracer needs the lock (`dl_iterate_phdr()`) for return addresses it hasn't unwound before. Android only, see below.
- **`low-stack`**: less than 64KB are left between the call's stack pointer and the lowest usable address of the thread's stack. Not checked in Java hooks, which have no CPU context.
- **`before-ready`**: `targetReady` hasn't resolved yet. A native hook can fire on a thread that is still attaching to the Java VM: `Java.vm.tryGetEnv()` already returns its `JNIEnv`, but walking its Java stack crashes the app. Never on iOS, which has no `targetReady`.

**Inside the linker itself:**

- **A thread that is inside `dlopen()` or `dlclose()`**, e.g. in a library constructor, is no reason: it holds the linker's lock, which is recursive, so its own stack walks don't wait for it.
- **`JNI_OnLoad`** doesn't run inside the linker at all: ART calls it after `dlopen()` has returned.
- **The agent's code** only runs inside the linker in library constructors and destructors, the functions they call, and Frida's module observer. The linker never calls libc's functions while it loads a module, as it has its own copies of e.g. `mmap` and `openat`.

**On iOS**, `watchLinker()` does nothing and `linker-busy` is never reported. A thread can wait for the agent while it holds dyld's lock, as on Android: dyld's `dlopen()` and `dlclose()` keep its API lock while they run the add-image callbacks, among them Frida's module observer, and the initializers, e.g. a C++ constructor or an Objective-C `+load`. But frooky's stack traces don't wait for that lock while holding the agent's:

- **Backtracers:** Frida's accurate one on Darwin only follows the frame pointers on the thread's stack and calls nothing of dyld (`gumdarwinbacktracer.c`). The fuzzy one scans the stack against memory ranges it read from the kernel.
- **`DebugSymbol.fromAddress()`** uses CoreSymbolication, which Frida loads with `dlopen()` the first time. While it runs, it releases the agent's lock (`gumquicksymbol.c`), so the thread inside dyld can go on, and the hooked call waits at most until that thread's `dlopen()` returns. One case remains inside Frida, see [below](#known-deadlock-on-ios).
- **`ModuleMap`**, which the caller filters use, reads Frida's module registry, and Frida doesn't hold the registry's lock while it calls the module observer.

#### Known Deadlock on iOS

The app can freeze if frooky looks up a symbol, for `nativeStackTrace` or for the report of `-v`, while another thread loads a library:

1. Frida creates its symbolicator while it holds a lock of its own (`gum_try_obtain_symbolicator()` in `gumsymbolutil-darwin.c`), and CoreSymbolication then waits for dyld.
2. The other thread is inside `dlopen()`, where Frida's module callback waits for the same lock of Frida.

This can also happen after the first lookup, when Frida creates the symbolicator again.

It is rare: it was seen once, in the iOS Simulator with Frida 17.32.1. frooky has no workaround for it. Restart the app if it happens.

The checks for unsafe calls cover the known ways a stack walk crashes or hangs the app, not every one. That's why frooky still warns about stack traces on high-frequency libc functions, and why stack traces of `sigprocmask` are [blocked](#danger-zone-blocked-native-functions).

### How Native Stack Traces Are Captured

**Native frames:** frooky calls `Thread.backtrace()`, which stops after `maxStackFrames`, with one of Frida's two backtracers:

| Backtracer                       | Used                                                                                                                                                       | How it finds the frames                                                                      |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Accurate (`Backtracer.ACCURATE`) | On Android x86_64 and on iOS                                                                                                                               | Follows the unwind information (libunwind) on Android and the frame pointers on iOS          |
| Fuzzy (`Backtracer.FUZZY`)       | Always on Android arm64, on every architecture at `linker-busy`, and if the accurate one returns no frame at all, e.g. for code without unwind information | Scans the stack for values that look like return addresses, and can include some that aren't |

- **Android arm64:** since Frida 17.24.0, the libunwind of the accurate backtracer crashes the app (`SIGSEGV`) while unwinding frames of ART's `.oat` files without `.eh_frame` (`requiresFuzzyBacktracer()`).
- **At `linker-busy`:** the fuzzy backtracer doesn't need the linker's lock. frooky checks this again right before the walk, as another thread can enter the linker while the Java stack is captured.
- **Symbols:** `DebugSymbol.fromAddress()` reads the modules' symbol tables and doesn't need the linker's lock either. On iOS, see [Unsafe Calls](#unsafe-calls). frooky looks up the byte before each return address: after a call that never returns, e.g. of `exit()`, the return address can already belong to the next function.

**Java frames (Android):** a new `Throwable` holds ART's managed stack, which frooky reads as text with `Log.getStackTraceString()` when the event is sent, see [Java Hooks: Stack Traces](./java.md#stack-traces). frooky resolves the methods of `Throwable`, `Log` and `StackTraceElement` at `targetReady` (`PlatformStackTrace.prepare()`). Later walks at `linker-busy` then don't need to resolve classes while another thread holds the linker's lock.

**Linker watch (Android):** when the agent starts, before any hook is installed, `watchLinker()` hooks the linker's entry points `__loader_dlopen`, `__loader_android_dlopen_ext` and `__loader_dlclose` and counts the threads inside them. These entry points run before the linker takes its lock, so their callbacks never wait for the agent while holding it.

**Stack bounds:** read once per thread and cached by thread ID.

- **On Android**, `pthread_getattr_np()` counts the guard pages below a thread's stack as stack, e.g. 20KB on Android 15 x86_64, so frooky moves the lower bound above them. Looking them up takes 1-2 ms. So frooky only does it once a call on the thread has less than 320KB left above the uncorrected bound, which most threads never reach.
- **On iOS**, they come from `pthread_get_stackaddr_np()` and `pthread_get_stacksize_np()`. libSystem's `sigaltstack()` has the fields of its `stack_t` in another order, which the check for `signal-stack` knows.
- **A stack pointer outside the cached bounds**, e.g. of a new thread with a reused ID, looks the bounds up again.

If requested frames are missing, the event's `stackTrace` has a `skipped` field with the reason, see [Skipped Stack Traces](../stack-traces.md#skipped-stack-traces). The example [`03_stack_traces_while_loading.yaml`](../examples/android/native/08_early_hooking/03_stack_traces_while_loading.yaml) records the stack traces of a library's constructor and `JNI_OnLoad`.

**Sources:**

- [`unsafeContext.ts`](../../frooky/agent/src/shared/gum/unsafeContext.ts) (`detectUnsafeContext()`, `watchLinker()`, `stackBounds()`)
- [`nativeStackTrace.ts`](../../frooky/agent/src/shared/gum/nativeStackTrace.ts)
- [`androidStackTrace.ts`](../../frooky/agent/src/android/androidStackTrace.ts), [`iosStackTrace.ts`](../../frooky/agent/src/ios/iosStackTrace.ts)

## Caching

Besides the [shared caches](./README.md#caching):

| What                                                   | Cached per                                   | Where                                 |
| ------------------------------------------------------ | -------------------------------------------- | ------------------------------------- |
| Module lookup                                          | module, for all hooks that name it           | `NativeHookManager`                   |
| Exports of a module that is loading                    | module                                       | `moduleExports()`                     |
| Sections and imports of a module                       | module path and base address                 | `nativeAddressResolver.ts`            |
| What a C type stands for, and its shape                | type, without an entry in `types`            | `cTypesOf()`                          |
| Argument slots of the params                           | hook, when it is installed                   | `NativeHookManager.createCallbacks()` |
| Address ranges of the modules a `callerFilter` matches | hook, updated when a module loads or unloads | `NativeCallerFilter`                  |
| Range table the CModule reads                          | function, replaced when the ranges change    | `NativeFilteredListener`              |

**Source:** the files in the `Where` column
