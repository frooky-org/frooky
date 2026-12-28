# Under the Hood

> [!NOTE]
> **Optional reading.** You don't need these pages to use frooky, to write hook files or to read the output: the pages of the [documentation index](../README.md) have all you need for that.

These pages explain how frooky works internally, for interested readers and contributors:

- what happens to a hook from the hook file to the installed hook, and when each kind of hook is installed
- how filters decide which calls are recorded, and how values are decoded
- how events reach the host

Read them if you want to know why something behaves the way it does, e.g. why a hook shows up as `waiting`, why a call during startup was missed, or why a filtered hook still slows the app down.

**What all hook kinds share:**

| Page                                                    | Content                                                                                                      |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| This page                                               | The agent, the app's startup, the life of a hook from the hook file to its installation, filters and caching |
| [Decoders](./decoders.md)                               | How the decoder of a value is chosen, the registries, and which file to change                               |
| [Events](./events.md)                                   | The steps of a recorded call, stack traces, sending events, the crash and self-termination reporters         |
| [Scripts and Runtimes](./runtime.md)                    | `-l` scripts, QuickJS and V8, compiled C code, detaching                                                     |
| [Additional Performance Measurements](./performance.md) | Where the time goes, and the measured times of each step                                                     |

**What is special about each kind.** These pages have the same sections: overview, life of a hook, filters, decoders, stack traces and caching.

| Page                           |   Platforms   | Hooks                                                        |
| ------------------------------ | :-----------: | ------------------------------------------------------------ |
| [Native Hooks](./native.md)    | Android, iOS  | Functions of native libraries by symbol or offset (`module`) |
| [Java Hooks](./java.md)        |    Android    | Methods of Java and Kotlin classes (`javaClass`)             |
| [Objective-C Hooks](./objc.md) |      iOS      | Methods of Objective-C classes (`objcClass`)                 |
| [Swift Hooks](./swift.md)      | iOS (preview) | Methods of Swift classes, structs and enums (`swiftType`)    |

**Developer notes on Swift (iOS, preview):**

| Page                                                  | Content                                               |
| ----------------------------------------------------- | ----------------------------------------------------- |
| [Swift Calling Convention](../swift-abi.md)           | In which registers and memory Swift passes its values |
| [Swift ABI Measurements](../swift-abi/README.md)      | The measurements behind these rules, and the probe    |
| [Workarounds for the Swift Bridge](./swift-bridge.md) | Bugs of `frida-swift-bridge`, and what frooky adds    |

<!-- TOC -->

- [Overview](#overview)
  - [Hook Kinds per Platform](#hook-kinds-per-platform)
  - [Source Layout](#source-layout)
- [App Startup per Platform](#app-startup-per-platform)
  - [Android: `targetReady`](#android-targetready)
  - [iOS: No `targetReady`](#ios-no-targetready)
- [Life of a Hook](#life-of-a-hook)
  - [Host Validation and Normalization](#host-validation-and-normalization)
  - [Hook Initialization](#hook-initialization)
  - [Resolutions: Right Away or Later](#resolutions-right-away-or-later)
  - [Several Hooks on One Method or Function](#several-hooks-on-one-method-or-function)
  - [Keeping Hooks Current](#keeping-hooks-current)
- [Filters](#filters)
  - [Caller Filters](#caller-filters)
  - [Argument and Return Filters](#argument-and-return-filters)
- [Caching](#caching)

<!-- /TOC -->

## Overview

frooky has two parts:

- The **host** (Python) runs on your machine. It parses the command line, reads and validates your hook files, connects to the device, writes `output.ndjson` and shows the status bar.
- The **agent** (TypeScript) is injected into the app by Frida. It normalizes the hook declarations, finds the classes, methods and functions they declare, installs the hooks and decodes the values. There is one agent per platform, `agent-android.js` and `agent-ios.js`, built from the same shared code plus the platform's own.

The diagram shows the simplified flow for a spawn:

- **Resolver** stands for everything that finds what a hook declaration names: the class, type or module, the method, symbol or offset in it, and the decoders for its values (steps 6 to 8), see [Life of a Hook](#life-of-a-hook).
- **When attaching,** the resume (step 12) is skipped and `targetReady` resolves right away.
- **On iOS,** there is no `targetReady`, so steps 13 to 17 don't apply, see [App Startup per Platform](#app-startup-per-platform).

```mermaid
sequenceDiagram
    autonumber
    participant Host
    box rgba(128, 128, 128, 0.15) frooky agent
        participant FA as FrookyAgent
        participant R as Resolver
        participant HM as Hook managers
    end
    participant App

    Host->>Host: parse and validate the hook files
    Host->>App: spawn suspended (-f) or attach (-p, -n, -N, -F)
    Host->>FA: inject and initialize the agent
    Host->>FA: send the hook files
    FA->>FA: normalize and diff<br/>the hook declarations
    FA->>R: resolve the declarations
    R->>R: find the class, type or module, the method,<br/>symbol or offset, and the decoders
    R-->>FA: resolved hooks
    FA->>HM: install the hooks that need no event<br/>(e.g. Java framework classes, installEarly: true)
    HM->>App: hook the methods and functions
    FA-->>Host: loadFrookyConfigs() returns
    Host->>App: resume (spawn only)
    App-->>FA: targetReady (Android only, from Java.perform)
    FA->>R: look up what is still resolving
    R-->>FA: resolved hooks
    FA->>HM: install the hooks found now and the<br/>native hooks that waited for targetReady
    HM->>App: hook the methods and functions
    Note over FA,R: classes, types and modules not loaded yet: waiting
    App-->>R: later: loads a library or creates a class loader
    R-->>FA: resolved hooks
    FA->>HM: install the hooks that waited for it
    HM->>App: hook the methods and functions
    FA-->>Host: progress reports
```

The host validates the hook files locally, then starts the agent and hands it the validated hook files over Frida's RPC. Everything after that, from normalizing the declarations to installing the hooks, happens inside the app's process.

The agent sends four kinds of messages back (see [Sending Event Batches to the Host](./events.md#sending-event-batches-to-the-host)):

- batches of events
- progress reports for the status bar
- crash reports, see [Crash Reporter](./events.md#crash-reporter)
- with `-v` or `-vv`, self-termination reports, see [Self-Termination Reporter](./events.md#self-termination-reporter)

The output of `-l` scripts that run in the agent's script comes as messages too, see [User Scripts](./runtime.md#user-scripts).

The RPC exports of both agents are the same:

| Export                                    | Used for                                                                                                                         |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `loadUserScript`                          | An `-l` script that uses a bridge, see [User Scripts](./runtime.md#user-scripts)                                                 |
| `initFrookyAgent`                         | Creates the `FrookyAgent`                                                                                                        |
| `describeApp`                             | The app in [`session-start`](../output.md#session-start) if it contains Frida Gadget, as Frida then only knows the Gadget        |
| `loadFrookyConfigs`, `updateFrookyConfig` | The hook files at the start, and one that is loaded again, see [Keeping Hooks Current](#keeping-hooks-current)                   |
| `hookStatistics`                          | The `s` key                                                                                                                      |
| `hookSummary`                             | The hooks of [`session-end`](../output.md#session-end)                                                                           |
| `checkFrookyConfigs`                      | Looks up the hooks without installing them. Only the integration tests use it, to check that the hooks of the examples are found |
| `prepareDetach`                           | See [Detaching](./runtime.md#detaching)                                                                                          |

`initFrookyAgent` and `loadUserScript` refuse to run on the wrong platform: the Android agent needs the Java VM, the iOS agent the Objective-C runtime. `FrookyAgent` also refuses a 32-bit process.

**Sources:**

- [`runner.py`](../../frooky/runner/runner.py) (attach or spawn, RPC calls, resume)
- [`entryPoint.ts`](../../frooky/agent/src/shared/entryPoint.ts), [`android/platform.ts`](../../frooky/agent/src/android/platform.ts), and [`ios/platform.ts`](../../frooky/agent/src/ios/platform.ts) (RPC exports and platform specs)
- [`FrookyAgent.ts`](../../frooky/agent/src/FrookyAgent.ts)
- [`messages.py`](../../frooky/runner/messages.py) (agent messages on the host)

### Hook Kinds per Platform

`FrookyAgent` is the same on both platforms. The platform's entry point passes it all hook kinds of that platform (`HookKindDefinition`), each with its collection predicate, collection normalizer, hook manager factory, target/lookup descriptions and supported settings:

| Platform | Hook kinds                         | Hook managers                                              |     Stack trace     |
| -------- | ---------------------------------- | ---------------------------------------------------------- | :-----------------: |
| Android  | `javaClass`, `module`              | `JavaHookManager`, `NativeHookManager`                     | `AndroidStackTrace` |
| iOS      | `objcClass`, `swiftType`, `module` | `ObjcHookManager`, `SwiftHookManager`, `NativeHookManager` |   `IosStackTrace`   |

A hook collection of a kind the platform doesn't have, e.g. an `objcClass` collection on Android, is skipped with a warning (`Skipping the Objective-C hook collections of ...`). A `metadata.platform` that differs from the device is only a warning: the hook file is still loaded.

Every hook manager extends `HookManager`, which resolves the decoders, the `slice` sources, the `argFilter`s and the `returnFilter` of a hook, and decodes its values. Each hook manager adds how it finds what a declaration names and how it installs the hooks:

| Hook manager        | Finds                                                                                                    | Installs with                                                             |
| ------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `NativeHookManager` | the module, then the symbol in its exports or `base + offset`                                            | Frida's Interceptor, with a CModule listener for filtered functions       |
| `JavaHookManager`   | the class in the app's class loaders, then the method's overloads                                        | frida-java-bridge: a replaced implementation per overload                 |
| `ObjcHookManager`   | the class in the Objective-C runtime, then the method's implementation (IMP)                             | Frida's Interceptor on the IMP, or a swizzled IMP where it can't patch it |
| `SwiftHookManager`  | the type in the Swift metadata of the loaded modules, then the method in the module's symbols or exports | frida-swift-bridge (preview): `Swift.Interceptor.attach` / `attachAsync`  |

**Sources:**

- [`hookKind.ts`](../../frooky/agent/src/shared/hook/hookKind.ts) (`HookKindDefinition`)
- [`javaHookKind.ts`](../../frooky/agent/src/android/java/javaHookKind.ts), [`objcHookKind.ts`](../../frooky/agent/src/ios/objc/objcHookKind.ts), [`swiftHookKind.ts`](../../frooky/agent/src/ios/swift/swiftHookKind.ts), [`nativeHookKind.ts`](../../frooky/agent/src/shared/native/nativeHookKind.ts)
- [`androidHookKinds.ts`](../../frooky/agent/src/android/androidHookKinds.ts), [`iosHookKinds.ts`](../../frooky/agent/src/ios/iosHookKinds.ts) (the kinds of a platform)
- [`hookManager.ts`](../../frooky/agent/src/shared/hook/hookManager.ts)

### Source Layout

The agent of a platform is built from the folder of the platform and `src/shared/`. The two platforms never import each other, `src/shared/` imports neither, and oxlint rejects an import that breaks this:

| Folder                     | In the agent of | Holds                                                                                                                                      |
| -------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/android/`, `src/ios/` | one platform    | the platform's entry point, stack trace and readiness, its hook kinds, and the [registries](./decoders.md#registries) of what frooky knows |
| `src/shared/`              | both            | input and output types (`input/`, `output/`), settings, `HookManager`, the decoder resolver, filters and events                            |
| `src/shared/native/`       | both            | the native hook kind: how a C function is hooked and a C value is read                                                                     |
| `src/shared/gum/`          | both            | what several hook kinds need of Frida Gum, e.g. listeners and caller filters                                                               |

Every hook kind has the same parts, so code is in the same place in each: `android/java/`, `shared/native/`, `ios/objc/` and `ios/swift/`. In `ios/`, Swift code imports Objective-C code, as Swift values bridge to Objective-C objects, but not the other way around. The only exception is `objcDecoderResolver.ts`, as an Objective-C object can have fields of Swift.

| Part                                | File or folder                                                                        |
| ----------------------------------- | ------------------------------------------------------------------------------------- |
| The kind's `HookKindDefinition`     | `<kind>HookKind.ts`                                                                   |
| Hook manager, hook, event and `set` | `hook/`                                                                               |
| Decoders                            | `decoders/`, and the functions that they use in `decoders/helpers/`                   |
| Decoder resolver, value converter   | `decoders/framework/`                                                                 |
| Registry                            | `decoders/framework/`; for C one per platform, in `android/native/` and `ios/native/` |
| Lookups and types of the language   | next to them, e.g. `jni.ts`, `objcTypes.ts`                                           |

## App Startup per Platform

Android and iOS differ in when a hook can be installed while the app starts:

| Platform                        | `targetReady`                                                  | Hooks that wait for it                                                                                                           | `Readiness` strategy |
| ------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| [Android](#android-targetready) | The app's class loader exists, its `Application` class is next | App classes, class wildcards, hooks with a `classLoader` or `includeSubclasses: true`, native hooks without `installEarly: true` | `TargetReady`        |
| [iOS](#ios-no-targetready)      | None                                                           | None                                                                                                                             | `ImmediateReadiness` |

The platform's entry point passes its `Readiness` strategy to `FrookyAgent`, so the shared and native code can wait for `targetReady` without knowing the platform: on iOS, it is resolved from the start. When a pending readiness resolves (Android), `FrookyAgent`:

1. prepares the platform's stack traces (`PlatformStackTrace.prepare()`)
2. marks `targetReady` as reached (`isTargetReady`), which ends the `before-ready` check of native hooks. `setReadiness()` gave the check a getter for this value when the agent was created.
3. logs `targetReady: the app's code is loaded and about to run, installing the hooks that waited for it`

Each hook manager then looks up what waited for it (see [Resolutions](#resolutions-right-away-or-later)).

**With `--delay`,** the host loads the agent's script and the `-l` scripts into the paused app and resumes it. After the delay, it calls `initFrookyAgent()` and `loadFrookyConfigs()`, which start all work in the app: `Java.perform()`, the linker watch and every lookup. From then on, everything is as below, or as after attaching if the app is past `targetReady`. The only difference is that frooky doesn't hold the app's main thread back (`holdBackApp: false`).

### Android: `targetReady`

**`targetReady`** is the point in the startup of an Android app at which the app's own code is loaded and about to run. Three things wait for it:

- **Lookups of the app's own classes**, which are only found through the app's class loader, and lookups with a class wildcard, a `classLoader` or `includeSubclasses: true`, which search all class loaders, see [Java Hooks: Resolve the Class](./java.md#resolve-the-class).
- **Native hooks without `installEarly: true`**, as a hook can deadlock the runtime while it starts, see [Native Hooks: Timing on Android](./native.md#timing-on-android).
- **The Java frames of a native hook's stack trace**, as walking the Java stack of a thread that is still attaching to the Java VM crashes the app, see [Native Hooks: Stack Traces](./native.md#stack-traces).

`targetReady` resolves once Android has created the app's class loader and is about to load the app's `Application` class. A `Java.perform()` callback resolves it, as `Java.perform()` only runs its callback once it knows the app's class loader:

- **When spawning,** frida-java-bridge runs the callback inside the first `ActivityThread.getPackageInfo()` call, as soon as the class loader exists. That call comes from the app's main thread in `handleBindApplication()` or from a binder thread that prepares the first activity, whichever is first.
- **When attaching,** the application already exists and `targetReady` resolves right away.

**frooky holds the app's main thread back** until every hook that waited for `targetReady` is installed or waits for its class or module (`FrookyAgent.whenTargetReadyHandled()`). Otherwise the main thread would load the `Application` class while a binder thread still installs these hooks:

- **Where:** in front of `LoadedApk.makeApplication()` (`makeApplicationInner()` since Android 13), which loads the `Application` class.
- **How:** the main thread waits on a semaphore, which gives up the agent's JS lock, so other threads run the agent's code meanwhile.
- **How long:** at most 10s, as Android ends an app 15s after its process has started, with an ANR (measured on Android 15). The waiting thread watches the time itself (`sem_timedwait()`), as no timer fires while the JS thread installs hooks. It gets the JS lock between two of them, as each call of a native function gives it up.
- **Afterwards:** the method is unhooked before the threads are let go.

**The app's component factory runs before `targetReady`**, if the manifest declares one (`android:appComponentFactory`). It is the only code of the app that does:

- **Why:** frida-java-bridge asks the `LoadedApk` for its class loader before it runs the callback, and `LoadedApk.getClassLoader()` creates the factory together with the class loader.
- **Effect:** the factory's static initializer and constructor, and the native libraries they load, run before any hook that waits for `targetReady` is installed. See [Native Hooks: Early Hooking on Android](./native.md#danger-zone-early-hooking-on-android).

### iOS: No `targetReady`

iOS has no `targetReady` point: the iOS agent uses `ImmediateReadiness`, so `isTargetReady` is `true` from the start, also when spawning. That means:

- Every hook is installed as soon as its class, type or module is found, before the app is resumed if it is already loaded.
- Native hooks don't wait: `installEarly: true` has no effect, and frooky doesn't hold back any thread of the app.
- Stack traces are never skipped as `before-ready`; iOS stack traces have no Java frames anyway (`javaStackTrace` has no effect).

A class or type that isn't loaded yet is looked up again whenever modules have loaded, as there is no later point to wait for:

- **One observer:** `ModuleRegistry` attaches one module observer (`Process.attachModuleObserver()`) and keeps it for the session, as re-attaching replays `onAdded()` for every loaded module.
- **The lookups wait until the classes are registered:** the observer calls back while dyld maps a module, and the Objective-C runtime registers its classes after that. `LoadedClasses` finds out in two ways:
  - **`NSBundleDidLoadNotification`:** `NSBundle` posts it on the thread that loads the bundle, before the app gets it. The hooks are installed right there, so no call of the app is missed. There is none for `dlopen()`.
  - **A check every millisecond,** on Frida's JS thread, for every other load: `objc_copyClassNamesForImageHeader()` gives nothing until the runtime has registered a module. Other functions of the runtime look up the path of every loaded image, which takes up to 54ms per call in the Simulator.
- **A module that the Objective-C runtime doesn't register** is looked at 50ms after the last module load, as a Swift type can be in it. frooky goes on checking every 10ms for 2s, in case that the runtime only needs longer.
- **`objc_addLoadImageFunc()` is no way around it:** iOS calls it once the classes are registered and before the first code of the module runs, but with the lock of the Objective-C runtime held. Looking up a class there needs the same lock and ends the app. It also has no counterpart that unregisters it when frooky detaches.
- **What can be missed:** the code that a module runs while it loads, e.g. `+load` methods and initializers, and after a `dlopen()` also the calls until the next check has installed the hooks.
- **Native hooks don't wait for the classes:** they use `ModuleRegistry.onLoadSync()` inside the module observer's callback, see [Native Hooks](./native.md#resolve-the-module).

**Sources:**

- [`targetReady.ts`](../../frooky/agent/src/android/targetReady.ts) (`targetReady` on Android, holding the main thread back)
- [`platform.ts`](../../frooky/agent/src/shared/platform.ts) and [`ios/platform.ts`](../../frooky/agent/src/ios/platform.ts) (`Readiness` and `ImmediateReadiness` on iOS)
- [`moduleRegistry.ts`](../../frooky/agent/src/shared/gum/moduleRegistry.ts) (`ModuleRegistry`), [`loadedClasses.ts`](../../frooky/agent/src/ios/loadedClasses.ts) (`LoadedClasses`)
- [`FrookyAgent.ts`](../../frooky/agent/src/FrookyAgent.ts) (`targetReady`, `whenTargetReadyHandled()`)

## Life of a Hook

The host validates all hook files before connecting to the device, then passes them at once to `loadFrookyConfigs` (step 4 of the [overview](#overview)):

- **Before the RPC call returns,** the hook files are normalized, and every hook that needs no event is resolved and installed. An event is `targetReady` (Android), or a class, type or module that loads later. In spawn mode, the host resumes the app right after (step 12), so these hooks are in place before any of the app's code runs.
- **After it has returned,** the other hooks keep resolving.

The terms on this page:

- **Hook file:** one YAML file, which the host sends to the agent as a config, identified by its path.
- **Hook declaration:** each method (Java, Objective-C, Swift) or symbol or offset (native) in a hook file, after normalization. Diffs and [states](#hook-initialization) count declarations, and the hook statistics list each hooked method or function of a declaration.
- **Hook:** what a declaration installs, one per Java overload, Objective-C method implementation, Swift method or native function. A declaration with a wildcard or several overloads can have many hooks.

Each hook file is processed on its own, all of them concurrently. Its hook declarations are normalized, compared with the previously loaded version of the file (see [Keeping Hooks Current](#keeping-hooks-current)), and the new, changed and retried ones are resolved and installed, all hook kinds concurrently.

**Source:**

- [`FrookyAgent.ts`](../../frooky/agent/src/FrookyAgent.ts) (`applyFrookyConfig()`, `resolveAndRegisterHooks()`)

### Host Validation and Normalization

```mermaid
flowchart LR
    yaml["Input YAML (hook file):<br/>InputFrookyConfig"]

    subgraph host["Python host validation"]
        direction TB
        vschema{"JSON Schema check<br/>(frooky-config.schema.json):<br/>types, patterns, platform decoders,<br/>unknown properties"}
        vschema -->|invalid| reject(["reject hook file"])
    end

    subgraph agent["Agent normalization"]
        direction TB
        norm["normalize hook declarations:<br/>• unpack shorthands (names, param tuples)<br/>• cascade merged settings to hook, params and returns<br/>• attach class, type or module scope"]
        norm --> safety["target safety & settings checks:<br/>• drop blocked methods or functions<br/>• reset unsupported settings"]
    end

    normHook(["Normalized internal types:<br/>JavaHookDeclaration / NativeHookDeclaration /<br/>ObjcHookDeclaration / SwiftHookDeclaration"])

    yaml --> host
    vschema -->|valid| agent --> normHook
```

The hook-file format is described twice in TypeScript, once for the user and once for the code that processes it:

- **Input types** (the public interface, `Input*` in `frooky/agent/src/shared/input/`) describe what a hook file may contain.
  - They are loose on purpose: most things can be written in several forms, e.g. a hook as just a method or symbol name or as an object, and settings can be left out.
  - `npm run build:jsonSchema` generates two schemas directly from them: [`docs/schema/frooky-config.schema.json`](../schema/frooky-config.schema.json), which editors use to check and autocomplete hook files, and `frooky/frooky-config.schema.json`, which the Python host validates hook files against.
- **Normalized types** (`JavaHookDeclaration`, `NativeHookDeclaration`, `ObjcHookDeclaration` and `SwiftHookDeclaration` in `frooky/agent/src/shared/hook/hookDeclaration.ts`, with `Param` and `RetType`) are what the rest of the agent works with. They are not part of the schema.
  - Each normalized hook declaration is self-contained and always has the same shape: it carries its class, type or module, its fully merged settings, and each parameter and return value carries its own.
  - The settings are split into `hookSettings`, how the hook records calls, and `decoderSettings`, which its parameters and return value start from.
  - So the hook managers, the decoders and the diff in [Keeping Hooks Current](#keeping-hooks-current) never look at the settings of the collection or the file, and never handle shorthands.

Normalization turns one into the other, e.g. this hook collection:

```yaml
- module: libssl.so
  settings:
    maxLength: 32
  hooks:
    - symbol: SSL_set_tlsext_host_name
      params:
        - SSL *
        - [const char *, name, { maxLength: 16 }]
```

Every parameter becomes a `Param` object with its `type`, its `name` if it has one, its `direction` and its complete decoder `settings`: the defaults, overridden by the file's settings, the collection's, the hook's and finally the parameter's own. The hook itself inherits its `module` and gets its complete settings, split in two:

```yaml
module: libssl.so
symbol: SSL_set_tlsext_host_name
params:
  - { type: SSL *, direction: in, settings: { maxDepth: 10, maxItems: 100, maxLength: 32, maxBytesRead: 1048576, byteFormat: auto } }
  - { type: const char *, name: name, direction: in, settings: { maxDepth: 10, maxItems: 100, maxLength: 16, maxBytesRead: 1048576, byteFormat: auto } }
hookSettings: { maxStackFrames: 5, nativeStackTrace: false, javaStackTrace: false, callerFilter: null, installEarly: false }
decoderSettings: { maxDepth: 10, maxItems: 100, maxLength: 32, maxBytesRead: 1048576, byteFormat: auto }
```

Java, Objective-C and Swift hooks may leave out `params`. Their normalized declaration then has none, and the hook manager builds the parameters from the method that it finds, see the language pages.

A hook file is checked in two places, on the Python host before connecting to the device (and before sending an edited file in `--watch` mode), and in the agent:

- **Host:** `validate_hook_config()` checks the parsed YAML directly against the generated JSON Schema (`frooky-config.schema.json`). It rejects unknown properties (such as a misspelled `returs`), unsupported `schemaVersion` values, invalid Java type descriptors or C types, wrong platform decoders, and malformed declarations. `metadata` doesn't change what is recorded, and has fields of your own only in `custom`.
- **Agent:** `normalizeKindHooks()` unpacks shorthands, merges settings and resets the settings a kind doesn't support to their defaults (`resetUnsupportedSettings()`). It also applies the safety rules that depend on the target: blocked Java methods ([Java](./java.md#danger-zone-blocked-java-methods)), blocked native functions, some of them only under V8, and warnings about `installEarly: true` ([native](./native.md#danger-zone-blocked-native-functions)).

**Sources:**

- [`config.py`](../../frooky/runner/config.py) (`validate_hook_config()`)
- [`hook_file_hints.py`](../../frooky/runner/hook_file_hints.py) (what the error of a rejected hook file says to write instead)
- [`input/`](../../frooky/agent/src/shared/input/)
- [`hookDeclaration.ts`](../../frooky/agent/src/shared/hook/hookDeclaration.ts)
- [`hookKind.ts`](../../frooky/agent/src/shared/hook/hookKind.ts), [`javaBlockedMethods.ts`](../../frooky/agent/src/android/java/hook/javaBlockedMethods.ts), [`nativeHookChecks.ts`](../../frooky/agent/src/shared/native/hook/nativeHookChecks.ts)

### Hook Initialization

```mermaid
flowchart LR
    subgraph resolving
        rm["resolve the<br/>class, type or module"]
        qm{"found?"}
        rs["resolve the method,<br/>symbol or offset"]
        qs{"found?"}
        ih["resolve the decoders,<br/>install the hooks"]
    end
    start(( )) -->|normalized<br/>hook declaration| rm
    rm --> qm
    qm -->|yes| rs
    qm -->|no| wait(["waiting"])
    wait -->|class, type or<br/>module loads| rs
    rs --> qs
    qs -->|yes| ih
    qs -->|no| nf(["not found"])
    ih --> hooked(["hooked"])
```

Each normalized hook declaration is initialized on its own: frooky resolves its class, type or module, then the method, symbol or offset in it, then the decoders for its values, and then installs its hooks. How each step works depends on the hook kind, see the language pages.

A hook declaration is in one of these states, shown in the status bar and the [hook statistics](../cli.md#hook-statistics):

| State       | Meaning                                                                                                                                                                            |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolving` | frooky is resolving its class, type or module, its method, symbol or offset, or the decoders for its values.                                                                       |
| `waiting`   | Its class, type or module isn't loaded yet. frooky watches the linker, the class loaders or the module loads for it. If it is loaded later, frooky will try to hook it then.       |
| `hooked`    | The hook is installed and ready to be called.                                                                                                                                      |
| `not found` | Its class, type or module is there, but the method, symbol or offset isn't, or resolving it failed. frooky doesn't look for it again until the hook file changes or you press `r`. |

A Swift declaration whose type isn't found is `waiting` until a module that has it loads, like an Objective-C one, see [Swift Hooks](./swift.md#resolve-the-type).

**Source:**

- [`FrookyAgent.ts`](../../frooky/agent/src/FrookyAgent.ts) (`resolveAndRegisterHooks()`, `reportWaiting()`)
- [`hookRegistry.ts`](../../frooky/agent/src/shared/hook/hookRegistry.ts) (states, statistics)

### Resolutions: Right Away or Later

Every hook manager implements `resolveHooks()`, which returns one **`Resolution`** per declaration:

- **The hooks, or `null`**, if the first lookup decides it. The class, type or module is loaded, and the method, symbol or offset exists (hooks) or doesn't (`null`, `not found`). `FrookyAgent` installs these hooks before `loadFrookyConfigs` returns.
- **A promise**, if the first lookup doesn't decide it. It settles once the lookups at `targetReady` have run (Android) or right after the first lookup (iOS):
  - with the hooks or `null`, if these lookups found the class or module
  - else with **`Waiting`**: a second promise that settles whenever the class, type or module loads. The declaration is `waiting` until then.

**`LaterHooks`** takes the hooks that a declaration gets after its resolution settled, e.g. those of a class that a wildcard matches in a class loader the app creates later, or of a module that matches a module pattern and loads later. `wanted()` tells a hook manager whether the declaration still exists; `onRemoved()` takes what stops its lookup, see [Keeping Hooks Current](#keeping-hooks-current).

**How the lookups find a class, type or module:**

- **One lookup for all declarations:** each hook manager groups the declarations by their class, type or module and looks each one up once, no matter how many declarations target it.
- **No polling:** frooky doesn't poll for classes, types or modules and doesn't wait a fixed time for them. On Android, one that isn't loaded yet is found while the app loads it; on iOS, when a module load brings it (see [iOS](#ios-no-targetready)).
- **`lookUpTypes()`** implements this on iOS for a class or type name or pattern, on top of `LoadedClasses`. The Objective-C and Swift hook managers use it.

**Sources:**

- [`hookManager.ts`](../../frooky/agent/src/shared/hook/hookManager.ts) (`Resolution`, `Waiting`, `LaterHooks`)
- [`typeLookup.ts`](../../frooky/agent/src/ios/typeLookup.ts) (`lookUpTypes()`)

### Several Hooks on One Method or Function

Two hook files, or two declarations of one, can hook the same method or function. Each hook records the call with its own settings and filters (see [Multiple Hooks on the Same Method or Function](../hook-files.md#multiple-hooks-on-the-same-method-or-function)). frooky installs the method or function once and runs all its hooks from there:

| Hook kind   | One per method or function                                                         | Source                                                                                                                                                    |
| ----------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native      | Interceptor listener per function: the JS listener or a `NativeFilteredListener`   | [`functionListeners.ts`](../../frooky/agent/src/shared/gum/functionListeners.ts)                                                                          |
| Java        | replacement per overload (`HookedOverload`), whose dispatcher runs every hook      | [`javaHookManager.ts`](../../frooky/agent/src/android/java/hook/javaHookManager.ts)                                                                       |
| Objective-C | Interceptor listener per implementation, or one swizzled implementation per method | [`functionListeners.ts`](../../frooky/agent/src/shared/gum/functionListeners.ts), [`objcSwizzle.ts`](../../frooky/agent/src/ios/objc/hook/objcSwizzle.ts) |
| Swift       | Interceptor listener per method                                                    | [`functionListeners.ts`](../../frooky/agent/src/shared/gum/functionListeners.ts)                                                                          |

**One listener per function** is what makes several hooks on it work at all: Frida's Interceptor keeps per-call data for only two listeners with both `onEnter` and `onLeave` on one function, and with a third, it calls none of their `onLeave`.

A script loaded with `-l` adds listeners of its own, so two of them with both callbacks on a function that frooky hooks reach the limit again.

**One dispatcher per overload** is the only way for Java, as frida-java-bridge allows only one replacement per Java method.

**The list of hooks of a method or function is replaced, never changed** (copy on write): a call that is running keeps running the hooks it started with.

**`onLeave` only if needed:** `FunctionListeners` attaches a listener without `onLeave` while no hook needs one (e.g. a native hook without `returns` and without `out` or `inout` parameters), and replaces it with one that has `onLeave` when such a hook is added.

**Events with the same content are merged.** This only happens for a function with more than one hook:

1. The code that runs the hooks opens a call group for its thread (`openCallGroup()`). A hooked function that hook code of the group calls doesn't open a second group.
2. `addEventToLog()` collects the events of that thread in the group.
3. When the last hook has run, `mergeSameRecords()` keeps one event for those with the same content, i.e. everything but `id`, `timestamp` and `hookFiles`, and adds the hook files of the others to it.

Each hook still decodes the values itself, so a call that five hook files record in the same way costs five times the decoding and gives one event.

**Sources:** [`callGroup.ts`](../../frooky/agent/src/shared/event/callGroup.ts), [`hookEvent.ts`](../../frooky/agent/src/shared/event/hookEvent.ts) (`mergeKey()`, `addHookFilesOf()`)

### Keeping Hooks Current

Every normalized declaration gets a fingerprint: its kind and its JSON with sorted keys (e.g. `objc:{...}`). A declaration that is in a hook file twice is loaded once.

On a [reload](../cli.md#watch-mode), unchanged declarations keep their installed hooks, removed ones are unhooked, and only new, changed or retried ones are resolved. On the first load, every declaration is new and starts in the state `resolving`.

```mermaid
flowchart TD
    reload["hook file changed (-w) or r key"] --> valid{"valid on host?"}
    valid -->|no| keep["warn, keep the previous version"]
    valid -->|yes| rpc["updateFrookyConfig():<br/>fingerprint per normalized declaration"]
    rpc --> known{"fingerprint in the<br/>previous version?"}
    known -->|yes| unchanged["unchanged:<br/>keeps its state and hooks"]
    known -->|"yes, not found, and r key"| retried["retried: resolving"]
    known -->|no| added["new: resolving"]
    rpc --> gone["fingerprints only in the previous version:<br/>removed, unregisterHooks()"]
    added --> resolve["resolveHooks()"]
    retried --> resolve
    resolve --> summary["log what changed, e.g.<br/>Updated hooks.yaml: 1 new, 3 unchanged"]
```

A changed declaration has a new fingerprint, so it is removed and added again: its old hooks are unhooked and its new version is resolved and installed. The summary counts such a pair with the same target (method or symbol) as `updated`. The diff runs before the first `await`, so reloads that come in quick succession apply in order.

**Lookups that are still running** stop when their declaration is removed (`LaterHooks.onRemoved()`):

- This applies to a declaration that still waits for its class, type or module, and to one with a wildcard that still looks for more.
- Its class lookup, its waiter in `NativeModuleWatcher` or its `ModuleRegistry` listener is dropped once no other declaration waits for the same class or module, so nothing is hooked when it loads later.
- Hooks that a lookup installs while the declaration is being removed are unhooked again as soon as they arrive.
- A retried declaration stops its previous lookup before it is resolved again.

**How unhooking works** differs by kind:

- **Native, Objective-C and Swift hooks** detach their Interceptor listener once it has no hook left, or restore the original implementation of a swizzled Objective-C method.
- **A Java overload** is reverted, but its replacement is kept until no thread can be inside it, see [Java Hooks: Unhooking](./java.md#unhooking).
- **On an iPhone without a jailbreak**, where code signing is `required`, frooky keeps the last listener of a function on purpose (`KEEP_LAST_LISTENER`), and uses it again for the next hook on the function. It records nothing without a hook.
  - Detaching it can crash the app with an access violation, if the function is hooked again right after that. Both hooks share one structure in the binary that `gum-graft` prepared. While a call is in flight, Frida destroys the context of the old hook later, and then clears a pointer that already belongs to the new one.
  - Only one such listener is kept per function, so that it leaves the function's other listeners their per-call data.

**Sources:**

- [`FrookyAgent.ts`](../../frooky/agent/src/FrookyAgent.ts) (`loadFrookyConfig()`, `cancelLookups()`)
- [`configDiff.ts`](../../frooky/agent/src/shared/hook/configDiff.ts) (diff)
- [`functionListeners.ts`](../../frooky/agent/src/shared/gum/functionListeners.ts) (`remove()`), [`interceptorWorkarounds.ts`](../../frooky/agent/src/shared/gum/interceptorWorkarounds.ts) (`KEEP_LAST_LISTENER`)
- [`watcher.py`](../../frooky/runner/watcher.py) (watch mode)
- [`runner.py`](../../frooky/runner/runner.py) (`r` key)

## Filters

Filters drop calls you aren't interested in. A dropped call still runs: frooky only skips decoding the rest of its values and doesn't create an event. The hook statistics (`s` key) count dropped calls in the `Filtered` column (`countFilteredCall()`).

### Caller Filters

A high-frequency function, e.g. `malloc`, is called mostly by code you aren't interested in: the runtime, the framework, system libraries and SDKs. A `callerFilter` drops these calls before frooky decodes any value, builds a stack trace or creates an event. A Java hook is the exception: it decodes and checks the parameters with an `argFilter` first.

`callerFilter` is one condition, or `not` with one, as in an `argFilter`, compiled once per hook (`compileCallerFilter()`). What the condition is compared with depends on the hook:

| Hook kind                               | Compared with                                                      | Costs                                                                                   |
| --------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| [Native](./native.md#caller-filters)    | the name of the module of the direct caller, by its return address | an address comparison, in native code (CModule) if possible                             |
| [Java](./java.md#caller-filters)        | each frame of the Java stack as `<class>.<method>`                 | a walk of the Java stack per call                                                       |
| [Objective-C](./objc.md#caller-filters) | the name of the module of the direct caller, by its return address | an address comparison, in native code (CModule) if possible, in JS for swizzled methods |
| [Swift](./swift.md#filters)             | the name of the module of the direct caller, by its return address | an address comparison in JS (`Swift.Interceptor`)                                       |

**What the filters share:**

- **Module ranges:** the native, Objective-C and Swift filters use `NativeCallerFilter`, which turns the matching modules into address ranges and keeps them current while modules load and unload. With `not`, the ranges are the addresses between the matching modules.
- **CModule listener:** native and Objective-C Interceptor hooks can use a `NativeFilteredListener`, which compares the return address in native code, so a call that no filter matches never enters JavaScript.
- **Who gets this listener:** only a function or method of which all hooks have a `callerFilter` and none needs Frida's own `CpuContext`, e.g. for a native stack trace. See [Native Hooks](./native.md#which-listener-a-function-gets), [Objective-C Hooks](./objc.md#which-listener-a-method-gets) and [Swift Hooks](./swift.md#filters).

See [Filter by Caller](../event-filters.md#filter-by-caller) for how to write them, examples and pitfalls.

**Sources:**

- [`nativeCallerFilter.ts`](../../frooky/agent/src/shared/gum/nativeCallerFilter.ts) (native, Objective-C and Swift `callerFilter`)
- [`nativeFilteredListener.ts`](../../frooky/agent/src/shared/gum/nativeFilteredListener.ts) (`callerFilter` in native code)
- [`functionListeners.ts`](../../frooky/agent/src/shared/gum/functionListeners.ts) (which listener a native, Objective-C or Swift function gets)
- [`callerFilter.ts`](../../frooky/agent/src/shared/hook/callerFilter.ts) (`compileCallerFilter()`)

### Argument and Return Filters

An `argFilter` drops a call by the decoded value of one of its parameters, a `returnFilter` by the decoded return value. Both work the same for every hook kind:

- **Compiled once per hook**, when the hook is installed: `compileArgFilter()` turns the filter into a function that takes the decoded value. A filter that doesn't compile, e.g. an invalid regular expression, was already dropped with its hook when the hook file was normalized (`dropInvalidValueFilters()`). `HookManager.compileReturnFilter()` rejects a `returnFilter` of a method or function without a return value.
- **Checked after decoding**: `HookManager.decodeArgs()` decodes the parameter, then checks it against its filter. On a mismatch it throws `FilterMismatchError`, which the hook managers count as filtered, not as an error.
- **Order of the parameters**: those with a filter are decoded before all others, wherever they are in the declaration (`decodeFilteredArgs()`). The filter of an `in` or `inout` parameter runs on enter, the one of an `out` parameter on leave, after the method ran.
- **Return value**: `HookManager.decodeReturnValue()` does the same for it, before the `out` parameters.
- **Calls that threw**: they have no return value to compare, so a `returnFilter` drops them, for every hook kind. The same applies to a call that frooky saw end without its return value, e.g. an Objective-C method that caught an exception itself, or an `async` Swift method whose result it can't observe. An `argFilter` of an `out` parameter compares the value at the time of the exception, and on a native or an Objective-C hook also drops a call that frooky saw end without its return value.
- **What is compared:** `not` inverts the result for the whole value, and one match is enough in a list or an object.
  - A value decoded by its runtime type, e.g. `{ type: "java.lang.String", value: "..." }` or an Objective-C object declared as `id`, is unwrapped to its inner value first.
  - Of a list, its elements are compared.
  - Of an object, e.g. `{ fd: 42, path: "/data/..." }` of `decoder: fd`, its fields are. With `{ fields: { <name>: <condition> } }`, each named field must exist (`Object.hasOwn()`) and match its compiled sub-filter after unwrapping `{ type, value }` wrappers, so missing fields return `false` even with `not` inside `fields`.
- **Names of constants:** `equals`, `min` and `max` compare a name that `constant` or `bitmask` shows by its number. `constantsForFilter()` looks the numbers up once, when the hook is installed: in the hook file, a Java class or the constants of system calls.
- **Integers beyond 2^53** are decoded as decimal text (`exactInteger()`). `equals` compares them as text, so they stay exact. `min` and `max` compare them as numbers, which is exact too, as these two limits are within ±2^53.

**What an `argFilter` saves:** it needs the decoded value, so it doesn't save the cost of decoding its own parameter, only of the parameters without a filter, the stack trace and the event.

**Together with a `callerFilter`:**

- **On a Java hook,** the `argFilter` runs before the `callerFilter`, which reads the whole Java stack and costs more than most decoders, see [Performance](./performance.md#where-the-time-goes). Don't add a `callerFilter` to save time there, as it makes the recorded calls slower.
- **On the other hook kinds,** it runs after the `callerFilter`. Add one too if both can drop the call.

**Sources:**

- [`argFilter.ts`](../../frooky/agent/src/shared/hook/argFilter.ts) (`compileArgFilter()`)
- [`hookKind.ts`](../../frooky/agent/src/shared/hook/hookKind.ts) (`dropInvalidValueFilters()`)
- [`hookManager.ts`](../../frooky/agent/src/shared/hook/hookManager.ts) (`decodeArgs()`)

## Caching

A hook runs inside the app's call, often thousands of times per second, and every lookup it repeats there slows the app down. So frooky resolves what it can once, when the hook file is loaded or the hook is installed, and caches what can only be looked up while the hook runs.

These caches are shared by all hook kinds; each page lists its own:

| What                                                                  | Cached per                                        | Where                                         |
| --------------------------------------------------------------------- | ------------------------------------------------- | --------------------------------------------- |
| Class, type or module lookup                                          | class, type or module, for all hooks that name it | each hook manager's `resolveHooks()`          |
| Decoders, `slice` sources and `argFilter` conditions                  | hook, when it is installed                        | `HookManager.resolveParamDecoders()`          |
| `callerFilter` conditions                                             | hook                                              | `compileCallerFilter()`, `NativeCallerFilter` |
| Symbol of a native stack frame (`DebugSymbol.fromAddress()`, ~35 µs)  | return address, up to 10,000                      | `nativeStackTrace.ts`                         |
| JSON text of the event fields that name the hooked method or function | hook                                              | `HookEvent.toJsonText()`                      |
| Stack bounds of a thread, for `low-stack`                             | thread ID, up to 4,096                            | `unsafeContext.ts`                            |

Most caches live as long as the agent. The per-hook ones go with the hook when it is unhooked, e.g. on a [reload](#keeping-hooks-current). The caches that grow with the app's addresses and threads are cleared once they reach their limit.

- [Native Hooks: Caching](./native.md#caching)
- [Java Hooks: Caching](./java.md#caching)
- [Objective-C Hooks: Caching](./objc.md#caching)
- [Swift Hooks: Caching](./swift.md#caching)
