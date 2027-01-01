# Under the Hood

> [!NOTE]
> **Optional reading.** You don't need these pages to use frooky, to write hook files or to read the output: the pages of the [documentation index](../README.md) have all you need for that.

These pages explain how frooky works internally, for interested readers and contributors. Read them if you want to know why something behaves the way it does, e.g. why a hook shows up as `waiting`, why a call during startup was missed, or how `set` changes a value in a running call. The sources at the end of a chapter lead to the code.

**What all hook kinds share:**

| Page                                 | Content                                                                                              |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| This page                            | The host and the agent, the app's startup, the life of a hook, filters, set values and caching       |
| [Decoders](./decoders.md)            | How the decoder of a value is chosen, the registries, and which file to change                       |
| [Events](./events.md)                | The steps of a recorded call, stack traces, sending events, the crash and self-termination reporters |
| [Scripts and Runtimes](./runtime.md) | `-l` scripts, QuickJS and V8, compiled C code, detaching                                             |

**What is special about each kind,** from finding and installing such a hook to its filters, decoders and stack traces:

| Page                           |   Platforms   | Hooks                                                        |
| ------------------------------ | :-----------: | ------------------------------------------------------------ |
| [Native Hooks](./native.md)    | Android, iOS  | Functions of native libraries by symbol or offset (`module`) |
| [Java Hooks](./java.md)        |    Android    | Methods of Java and Kotlin classes (`javaClass`)             |
| [Objective-C Hooks](./objc.md) |      iOS      | Methods of Objective-C classes (`objcClass`)                 |
| [Swift Hooks](./swift.md)      | iOS (preview) | Methods of Swift classes, structs and enums (`swiftType`)    |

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
- [Set Values](#set-values)
- [Caching](#caching)

<!-- /TOC -->

## Overview

frooky has two parts:

- The **host** runs on your computer, in Python. It checks the hook files, starts the app or attaches to it, and writes the events to the output file.
- The **agent** runs inside the app, as a Frida script in TypeScript. It finds the methods and functions that the hook files name, hooks them and decodes the values.

A hook reads its values from the memory of the app while the call is running, so nearly everything happens in the agent. When frooky spawns an app, the two work together like this:

```mermaid
sequenceDiagram
    autonumber
    participant Host
    participant Agent as Agent (in the app)
    participant App

    Host->>Host: check the hook files
    Host->>App: start it, paused
    Host->>Agent: load the agent, then the -l scripts
    Host->>Agent: send the hook files
    Agent->>App: install the hooks that wait for nothing
    Host->>App: let it run
    App-->>Agent: targetReady (Android)
    Agent->>App: install the hooks that waited for it
    App-->>Agent: loads a library or a class
    Agent->>App: install the hooks that waited for it
    App->>Agent: calls a hooked method or function
    Agent-->>Host: events, in batches
```

- **When attaching,** steps 2 and 6 don't exist, and `targetReady` is reached right away.
- **On iOS,** there is no `targetReady`, so steps 7 and 8 don't exist. In the iOS Simulator, the app isn't paused either, see [Timing](../ios.md#timing).
- **With `--delay`,** the app runs from step 3 on, and the agent only gets the hook files after the delay.

**There is one agent per platform,** and the host asks the device which one it needs. The agent refuses a process without the Java VM (Android) or the Objective-C runtime (iOS), and one with 32 bits. A [standalone build](../../frooky/agent/README.md#standalone-build) of the agent needs no host: it contains its hook files and runs with the plain Frida CLI.

**The two talk through Frida.** The host calls functions of the agent, e.g. to send a hook file. The [README of the agent](../../frooky/agent/README.md#host-build) lists them. The agent sends messages: the [events](./events.md#sending-event-batches-to-the-host), the progress for the status bar and the output of [`-l` scripts](./runtime.md#user-scripts). It also reports a [crash](./events.md#crash-reporter) and, with `-v`, the call with which the app [ends itself](./events.md#self-termination-reporter).

**Sources:** [`runner.py`](../../frooky/runner/runner.py) (a session on the host), [`device.py`](../../frooky/runner/device.py) (the device and its platform), [`messages.py`](../../frooky/runner/messages.py) (the messages of the agent), [`FrookyAgent.ts`](../../frooky/agent/src/FrookyAgent.ts) (the agent), [`entryPoint.ts`](../../frooky/agent/src/shared/entryPoint.ts) (what the host can call)

### Hook Kinds per Platform

Java, C, Objective-C and Swift find and call their methods and functions in different ways. Everything else is the same for all of them, e.g. the states of a hook, reloading, filters by value and sending events. So the core of the agent knows no language and no platform. A **hook kind** tells it what is special about one language:

| Hook kind                     | Platform     | Finds                                                                                  | Hooks with                                                                                                      |
| ----------------------------- | ------------ | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Java (`javaClass`)            | Android      | The class in the app's class loaders, then the overloads of the method                 | A replacement for each overload, made by frida-java-bridge                                                      |
| Native (`module`)             | Android, iOS | The module, then the function in its exports or at an offset                           | Frida's Interceptor, which calls a listener before and after the function                                       |
| Objective-C (`objcClass`)     | iOS          | The class in the Objective-C runtime, then the code of the method                      | The Interceptor, or [swizzling](./objc.md#swizzling) where Frida can't change the code                          |
| Swift (`swiftType`) (preview) | iOS          | The type in Swift's metadata, then the method in the symbols and exports of its module | The Interceptor. frida-swift-bridge reads the values, or frooky itself if all of them are simple, e.g. an `Int` |

The agent of a platform only contains the hook kinds of this platform. So it skips a hook collection of another kind with a warning, e.g. `objcClass` on Android.

**Sources:** [`hookKind.ts`](../../frooky/agent/src/shared/hook/hookKind.ts) (what a hook kind defines), [`hookManager.ts`](../../frooky/agent/src/shared/hook/hookManager.ts) (what all kinds share), [`androidHookKinds.ts`](../../frooky/agent/src/android/androidHookKinds.ts), [`iosHookKinds.ts`](../../frooky/agent/src/ios/iosHookKinds.ts) (the kinds of a platform)

### Source Layout

The host is in `frooky/`: `cli.py` reads the options, and `runner/` runs a session. The agent is in `frooky/agent/`, and is built from the folder of its platform and `src/shared/`:

| Folder                     | In the agent of | Holds                                                                                                                                    |
| -------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `src/android/`, `src/ios/` | one platform    | The platform's entry point, stack trace and startup, its hook kinds, and the [registries](./decoders.md#registries) of what frooky knows |
| `src/shared/`              | both            | The formats of hook files and events (`input/`, `output/`), and what all hook kinds share (`hook/`, `decoders/`, `event/`)               |
| `src/shared/native/`       | both            | The native hook kind: how a C function is hooked and a C value is read                                                                   |
| `src/shared/gum/`          | both            | What several hook kinds need of Frida Gum, the library behind the Interceptor, e.g. listeners and caller filters                         |

The two platforms never import each other, and `src/shared/` imports neither. oxlint rejects an import that breaks this.

Every hook kind has the same parts, so code is in the same place in each of `android/java/`, `shared/native/`, `ios/objc/` and `ios/swift/`:

| Part                                        | File or folder                                                                                           |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Definition of the kind                      | `<kind>HookKind.ts`                                                                                      |
| Hook manager, hook, event and `set`         | `hook/`                                                                                                  |
| Decoders                                    | `decoders/`, and the functions that they use in `decoders/helpers/`                                      |
| Decoder resolver, value converter           | `decoders/framework/`                                                                                    |
| Registry                                    | `decoders/framework/`; for C one per platform, in `android/native/` and `ios/native/`                    |
| Lookups and types of the language           | Next to them, e.g. `jni.ts`, `objcTypes.ts`                                                              |
| Workarounds for a bridge or the Interceptor | One file each, e.g. `javaBridgeWorkarounds.ts`, and `shared/gum/interceptorWorkarounds.ts` for all kinds |

`android/kotlin/` is not a hook kind, as `javaClass` hooks Kotlin code too. It holds what frooky knows about the language, e.g. how Kotlin compiles a `suspend` function, and the Java hook kind uses it.

In `ios/`, Swift code imports Objective-C code, as Swift values bridge to Objective-C objects, but not the other way around. The only exception is `objcValueConverter.ts`, as an Objective-C object can have fields that are declared in Swift.

## App Startup per Platform

A hook misses every call before it is installed. So frooky installs each hook as early as the platform allows:

| Platform                        | Installed right away                                                                                            | Installed at `targetReady`                                                                                                                  |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| [Android](#android-targetready) | Java hooks that name a class of Android, e.g. `javax.crypto.Cipher`, and native hooks with `installEarly: true` | Java hooks on classes of the app, on the classes below another one, or with a class wildcard or a `classLoader`, and all other native hooks |
| [iOS](#ios-no-targetready)      | All hooks                                                                                                       | -                                                                                                                                           |

What this means for a hook file is in [Hook Installation Timing](../hook-installation-timing.md).

**With `--delay`,** the agent only begins its work after the delay. It then does the same as below, or as after attaching if the app has passed `targetReady` by then. The only difference is that it never holds the app back.

### Android: `targetReady`

An app's classes are only found through its class loader, which doesn't exist yet when the app starts. Soon after Android has created it, the first code of the app runs. frooky has to install its hooks in between, and Android has no event for this moment.

**How frooky notices it:** `Java.perform()` of frida-java-bridge only runs its callback once the class loader exists. For this, the bridge hooks `ActivityThread.getPackageInfo()`, which Android calls early in the startup, and takes the class loader from the result. When frooky's callback runs, `targetReady` is reached. When attaching, this happens right away.

**Why frooky holds the app back:** Android calls `getPackageInfo()` on the main thread, and on a binder thread that prepares the first activity. If the binder thread comes first, both go on at the same time. For example, a hook file hooks `onCreate` of the app's `Application` class:

1. The binder thread reaches `targetReady`, and frooky starts to install the hook.
2. Meanwhile, the main thread would load the `Application` class and call `onCreate`. The hook would come too late.
3. So frooky also hooks the method that loads this class: `LoadedApk.makeApplication()`, or `makeApplicationInner()` since Android 13. The main thread waits there until each hook is installed, or waits for a class or library that loads later. Then frooky removes its own hook again.

The wait has to give up the [JavaScript lock](./runtime.md#javascript-runtimes), which the other thread needs to install the hooks. So the main thread waits in a function of the C library, for which Frida gives up the lock.

It ends after 10 s, as Android ends an app 15 s after its process has started (an ANR, measured on Android 15). The waiting thread looks at the clock itself, as no timer of JavaScript fires while frooky installs hooks. The app then goes on, and the other hooks follow.

**Of the app's own code, only the component factory runs earlier,** if the manifest declares one (`android:appComponentFactory`). Android creates it together with the class loader, which the bridge asks for before it runs the callback. So its static initializer, its constructor and the libraries that they load run before any hook that waits. Native hooks with `installEarly: true` [record them](./native.md#danger-zone-early-hooking-on-android).

**Native hooks wait too,** although they need no class loader, as one on e.g. `read()` can [deadlock the runtime](./native.md#timing-on-android) while it starts. Until then, their [stack traces](./native.md#stack-traces) have no Java frames: reading the Java stack of a thread that is still attaching to the Java VM crashes the app.

**Sources:** [`targetReady.ts`](../../frooky/agent/src/android/targetReady.ts)

### iOS: No `targetReady`

iOS needs no such moment. frooky installs each hook as soon as it finds its class, type or module, also before a spawned app is resumed. It holds no thread of the app back, and `installEarly: true` has no effect.

The difficult case is a class that loads later, as Frida reports a new library before the Objective-C runtime knows its classes. For example, an app loads `Payments.framework` when the user opens the shop, and a hook file hooks a method of its class `PaymentSheet`:

1. dyld maps the framework, and Frida reports it. Native hooks are installed now, as they [need no class](./native.md#resolve-the-module).
2. The runtime registers the classes. Then the first code of the framework runs, e.g. its `+load` methods. Hooks on its classes miss this code.
3. frooky notices that the classes are registered, and installs the hook.
4. The app uses `PaymentSheet`, and the hook records the calls.

How frooky notices step 3 depends on how the app loads the framework:

- **With `NSBundle`:** it posts `NSBundleDidLoadNotification` on the thread that loads the bundle, before the app gets the bundle. frooky installs the hooks on this thread, so no call of the app is missed.
- **In another way, e.g. with `dlopen()`:** there is no notification. A thread of Frida asks the runtime every millisecond whether it has registered the framework. Calls that the app makes until then are missed.

Why it works like this:

- **`objc_copyClassNamesForImageHeader()`** answers the question for one library: it returns nothing until the library is registered. Similar functions look up the path of every loaded library, which takes much longer.
- **A library without Objective-C** is never registered, but can have a Swift type. So frooky also searches it, once no library has loaded for 50 ms. In case the runtime only needs longer, it goes on asking for up to 2 s.
- **`objc_addLoadImageFunc()` can't be used.** iOS would call a function of frooky at the right moment, but with the lock of the Objective-C runtime held. Looking up a class needs the same lock and ends the app. There is also no way to remove the function when frooky detaches.
- **One module observer stays for the whole session.** Through it, Frida tells frooky about new libraries. Each new observer would first get all loaded ones again.
- **Before the observer, frooky creates an empty `NativeCallback`.** The first one in a process makes libffi load a library while it holds a lock. If Frida reported this load to frooky, installing the next hook could wait for this lock forever. Without this workaround, two hook files with Objective-C hooks froze an app on an iPhone without a jailbreak.

**Sources:** [`loadedClasses.ts`](../../frooky/agent/src/ios/loadedClasses.ts) (when classes are registered), [`moduleRegistry.ts`](../../frooky/agent/src/shared/gum/moduleRegistry.ts) (the module observer)

## Life of a Hook

```mermaid
flowchart LR
    file(["hook file"]) --> host["host: check<br/>the file"]
    host --> agent["agent: normalize<br/>its hooks"]
    agent --> type{"class, type or<br/>module loaded?"}
    type -->|yes| target{"method, symbol<br/>or offset there?"}
    type -->|no| waiting(["waiting"])
    waiting -->|it loads| target
    target -->|yes| hooked(["hooked"])
    target -->|no| missing(["not found"])
```

The agent works on all hook files at the same time, each on its own. Two terms are used below:

- **Hook declaration:** what a hook file says about one hook, e.g. `- init` for `javax.crypto.Cipher`.
- **Hook:** what is installed for it, one per Java overload, Objective-C method, Swift method or native function. The declaration above installs one hook on each overload of `init`, and one with a wildcard can install many.

### Host Validation and Normalization

A hook file can say the same thing in several ways, e.g. only name a method, or describe each of its parameters. The code that hooks and decodes should only have to know one form, and a mistake should show before the app starts. So a hook file goes through four steps:

1. **The host checks it** against a JSON schema, before it connects to the device. An unknown key or an invalid value rejects the whole file. The schema is generated from the TypeScript types of the agent, so both agree on the format. What a schema can't say, e.g. that `min` has to be smaller than `max`, is in [`hook_file_checks.py`](../../frooky/runner/hook_file_checks.py).
2. **The host adds what the agent can't do itself.** It replaces the names of [Apple's enums](./decoders.md#names-of-apples-enums) by their constants, as only the host has a table of them. In constants and in `set`, it sends whole numbers beyond 2^53 as text, as JavaScript would round them.
3. **The agent normalizes it:** each hook becomes a complete declaration, see the example.
4. **The agent skips single hooks that can't work,** and keeps the others. The reason is e.g. a [Java method](./java.md#danger-zone-blocked-java-methods) or a [native function](./native.md#danger-zone-blocked-native-functions) that breaks the app however it is hooked, or an unknown C type. It also repeats the checks of the host, as the [standalone agent](../../frooky/agent/README.md) runs without it.

For example, this hook collection:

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

becomes this declaration, here with only a few of its settings:

```yaml
module: libssl.so
symbol: SSL_set_tlsext_host_name
params:
  - type: SSL *
    direction: in
    settings: { maxLength: 32, maxItems: 100, ... }
  - type: const char *
    name: name
    direction: in
    settings: { maxLength: 16, maxItems: 100, ... }
hookSettings: { maxStackFrames: 5, nativeStackTrace: false, callerFilter: null, ... }
```

- **Every value has its complete settings:** the defaults, overridden by those of the file, the collection, the hook and the value itself. So no later code looks at the file or the collection.
- **A setting that a hook kind doesn't know** gets its default, e.g. `installEarly` in a Java hook. In the `settings` of the file, it is meant for the other hooks.
- **Java, Objective-C and Swift hooks can leave out `params`.** frooky then takes the parameters from the method, once it has found it.

**Sources:**

- On the host: [`config.py`](../../frooky/runner/config.py) (the check), [`hook_file_hints.py`](../../frooky/runner/hook_file_hints.py) (what an error message suggests instead), [`sdk_enums.py`](../../frooky/runner/sdk_enums.py) and [`set_values.py`](../../frooky/runner/set_values.py) (step 2)
- In the agent: [`input/`](../../frooky/agent/src/shared/input/) (the types of a hook file, and how they are normalized), [`hookDeclaration.ts`](../../frooky/agent/src/shared/hook/hookDeclaration.ts) (the normalized form)

### Hook Initialization

frooky looks up each declaration on its own: first the class, type or module, then the method, symbol or offset in it. Then it chooses the decoders of the values and installs the hooks. A declaration is always in one of these states, which the status bar and the [hook statistics](../cli.md#hook-statistics) show:

| State       | Meaning                                                                                                                                                  |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolving` | frooky is looking it up.                                                                                                                                 |
| `waiting`   | Its class, type or module isn't loaded yet. frooky hooks it as soon as it loads, see [below](#resolutions-right-away-or-later).                          |
| `hooked`    | Its hooks are installed. With a wildcard in the name of the class, type or module, it can still get more.                                                |
| `not found` | Its class, type or module doesn't have the method, symbol or offset, or the lookup failed. frooky only tries again if you change this hook or press `r`. |
| `skipped`   | frooky doesn't install the hook, e.g. on a [blocked function](../app-stability.md#blocked-functions), or because a setting doesn't fit the value.        |

The status bar counts `resolving` and `waiting` by class, type and module: ten hooks that wait for the same library are `1 waiting`.

**Sources:** [`FrookyAgent.ts`](../../frooky/agent/src/FrookyAgent.ts) (`resolveAndRegisterHooks()`), [`hookRegistry.ts`](../../frooky/agent/src/shared/hook/hookRegistry.ts) (states and statistics)

### Resolutions: Right Away or Later

Some classes and libraries are there when the app starts, others load minutes later or never. So frooky doesn't wait for all of them, but looks for what a declaration names at up to three moments:

| When                                            | What it finds                                                                                                                                                       |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Right away, while a spawned app is still paused | What is loaded already, e.g. `javax.crypto.Cipher` or `NSUserDefaults`. The host only lets the app run once these hooks are installed, so they see all of its calls |
| At [`targetReady`](#android-targetready)        | On Android, the app's own classes, in all class loaders that exist by then. The native hooks that waited are installed now too                                      |
| When it loads                                   | Everything else. Until then, the declaration is `waiting`                                                                                                           |

- **frooky doesn't search again and again.** Frida reports each new library, and frooky notices a new class loader by hooking the constructors of Android's class loaders. Then it only looks at what is new. Only on iOS, it asks the runtime for a short time [after a library has loaded](#ios-no-targetready).
- **The thread that loads something also installs the hooks,** before it goes on, so the app can't use the new code before. The exception is a framework that an iOS app loads without `NSBundle`.
- **Declarations that name the same class, type or module** share one lookup, if they are in the same hook file.
- **A wildcard in the name of the class, type or module** is compared with everything that loads, for the rest of the session. The same applies to the classes below an [interface or an abstract class](../hook-declaration.md#interfaces-and-abstract-classes), and with [`includeSubclasses`](../hook-declaration.md#includesubclasses).

**Sources:** [`watchLookup.ts`](../../frooky/agent/src/shared/hook/watchLookup.ts) (looking up a class or type now and later), [`typeLookup.ts`](../../frooky/agent/src/ios/typeLookup.ts) (the same on iOS, after a library has loaded)

### Several Hooks on One Method or Function

Two hook files can hook the same method, each with its own settings and filters, see [Multiple Hooks on the Same Method or Function](../multiple-hooks.md). Frida has two limits here:

- **The Interceptor** only keeps the data of a call for two listeners with both `onEnter` and `onLeave`. If a function has a third one, Frida calls none of their `onLeave`. Listeners of [`-l` scripts](../cli.md#scripts-with-a-bridge) count too.
- **frida-java-bridge** allows one replacement per Java method. A second one takes the place of the first.

So frooky hooks each function or overload only once, and runs all of its hooks from there. For example, three hook files hook `open()`, and the app opens a file:

1. Frida calls the one listener of frooky.
2. Each of the three hooks checks its own filters, and decodes the arguments with its own settings.
3. `open()` runs once.
4. Each hook that records the call decodes the return value and creates an event.
5. frooky compares the events. If all three say the same about the call, only one is left, which names all three hook files.

So the app gets one call and the output one event, but the values were decoded three times.

- **Hooks of different kinds aren't combined.** A native hook can be on the same code as an Objective-C or Swift hook, e.g. by its `offset`. The function then has two listeners, each hook records the call on its own, and frooky warns.
- **Hooks can be added and removed while calls are running.** frooky never changes the list of hooks of a function, but replaces it by a new one. So a running call isn't disturbed, and a new hook only sees the calls that start after it was added.

**Sources:**

- [`functionListeners.ts`](../../frooky/agent/src/shared/gum/functionListeners.ts) (native, Objective-C and Swift hooks), [`javaHookManager.ts`](../../frooky/agent/src/android/java/hook/javaHookManager.ts) (`dispatch()`, for Java hooks), [`objcSwizzle.ts`](../../frooky/agent/src/ios/objc/hook/objcSwizzle.ts) (swizzled methods)
- [`callGroup.ts`](../../frooky/agent/src/shared/event/callGroup.ts) (one event for the same content)

### Keeping Hooks Current

With [`-w`](../cli.md#watch-mode), you change a hook file while the app runs. If frooky installed all of its hooks again, it would miss calls meanwhile. So it only touches what has changed:

1. **The host looks at the files about twice a second.** It sends a file to the agent if its content has changed and is valid.
2. **The agent normalizes the new version,** and compares its declarations with the loaded ones. As a normalized declaration is complete, it is enough to compare them as text.
3. **An unchanged declaration** keeps its hooks and its state. One that is gone is unhooked, and a new one is looked up and installed. A changed one counts as both.

For example, a new name for a parameter only replaces the hook that has it. A new `maxStackFrames` at the top of the file replaces all hooks that inherit it, as each of them carries its complete settings.

A lookup ends with its declaration: if a hook is `waiting` for a class, and you remove it from the hook file, nothing is hooked when the class loads.

**Unhooking** has to take care of threads that are still in a call of the hooked method:

- **A Java method and a swizzled Objective-C method** get their original code back at once. frooky keeps its replacement until no thread is in it, see [Java Hooks](./java.md#unhooking) and [Objective-C Hooks](./objc.md#swizzling).
- **For all other hooks,** frooky detaches its listener once the last hook of the function is gone. Frida itself keeps what a running call still needs.
- **On an iPhone without a jailbreak,** frooky never detaches the last listener of a function. Without a hook, it records nothing, and the next hook on the function uses it again.

The last case is a workaround for a bug of Frida: the app can crash if a function is hooked again right after its last hook was removed. Both hooks share one structure in the binary, prepared by [`gum-graft`](../ios.md#frida-gadget-with-gum-graft). If a call is still running, Frida cleans up the old hook later, and then clears a pointer of the new one.

**Sources:**

- [`watcher.py`](../../frooky/runner/watcher.py) (changed files), [`configDiff.ts`](../../frooky/agent/src/shared/hook/configDiff.ts) (what has changed in a file)
- [`functionListeners.ts`](../../frooky/agent/src/shared/gum/functionListeners.ts) (detaching a listener), [`interceptorWorkarounds.ts`](../../frooky/agent/src/shared/gum/interceptorWorkarounds.ts) (Issue 2, the bug on iPhones)

## Filters

The earlier a filter can drop a call, the more time it saves: a `callerFilter` needs no value of the call, an `argFilter` needs one, and a `returnFilter` has to wait until the call is over. The call itself always runs, as frooky only skips its own work.

### Caller Filters

An app calls a function such as `malloc` thousands of times per second, and most of these calls come from code that you aren't interested in. If each of them entered JavaScript, the app would get slow, even without any event. So frooky checks a [`callerFilter`](../event-filters.md#filter-by-caller) before anything else, and in compiled C code where it can:

- **Native, Objective-C and Swift hooks** compare the return address of the call, which is in the code of the direct caller. For `{ equals: libapp.so }`, frooky looks up where `libapp.so` is in memory, so a call only has to compare numbers. With `not`, these are the addresses between the matching modules. frooky updates them when a module loads or unloads.
- **Java hooks** compare all methods on the Java stack. ART can list them as addresses, which is much faster than reading their names. A table says for each address whether the filter matches this method, so C code can decide. Only for a method that isn't in the table yet, JavaScript reads the names, see [Checking Callers in C](./java.md#checking-callers-in-c).

A call that the C code lets through goes on to JavaScript, where each hook of the function checks its own filter.

**In these cases, JavaScript has to check every call:**

- if another hook of the function has no `callerFilter`
- if a hook needs more than the C code can pass on, e.g. for a native stack trace or `set`, see [Which Listener a Function Gets](./native.md#which-listener-a-function-gets)
- in a [Swift hook](./swift.md#filters) (preview), but before it reads the arguments, which takes most of the time
- for a [swizzled](./objc.md#swizzling) Objective-C method
- on an iPhone without a jailbreak, where [C code can't be compiled](./runtime.md#compiled-c-code)

[Dropped Calls](../performance.md#dropped-calls) has the times.

**Sources:**

- [`nativeCallerFilter.ts`](../../frooky/agent/src/shared/gum/nativeCallerFilter.ts) (the addresses of the modules), [`nativeFilteredListener.ts`](../../frooky/agent/src/shared/gum/nativeFilteredListener.ts) (the check in C), [`functionListeners.ts`](../../frooky/agent/src/shared/gum/functionListeners.ts) (which functions get the C code)
- [`javaNativeFilter.ts`](../../frooky/agent/src/android/java/hook/javaNativeFilter.ts) (the check in C for Java hooks), [`callerFilter.ts`](../../frooky/agent/src/shared/hook/callerFilter.ts) (the condition of a filter)

### Argument and Return Filters

An `argFilter` and a `returnFilter` compare what the event would show, so frooky has to decode the value first. It decodes this value before all others, and does everything else only if the filter matches. For example:

```yaml
module: libc.so
hooks:
  - symbol: open
    params:
      - [const char *, path, { argFilter: { startsWith: /data/ } }]
      - [int, flags, { decoder: { bitmask: openFlags } }]
    returns: [int, { returnFilter: { min: 0 } }]
    settings:
      nativeStackTrace: true
```

1. The app calls `open()`, and frooky decodes `path`. If it doesn't match, the call is dropped: `flags` isn't decoded, and no stack trace is recorded.
2. Otherwise, frooky decodes `flags` and records the stack trace.
3. `open()` returns, and frooky decodes the return value. If the call has failed, it is dropped now, although nearly all of the work is done.

- **The filter is prepared once,** when the hook is installed. frooky also looks up the numbers of named constants then. So `{ equals: 1 }` matches a value that the event shows as `ENCRYPT_MODE`, and `{ equals: ENCRYPT_MODE }` one that it shows as `1`.
- **With a `callerFilter` too,** the caller is checked first, as this takes less time. Only if JavaScript has to check the callers of a Java hook, the `argFilter` comes first, as reading the Java stack takes longer.
- **A call without a return value never matches a `returnFilter`.** That is a call that throws, but also one whose end frooky can't observe, e.g. of some [`async` Swift methods](../ios.md#missing-events), or of an Objective-C method that [has caught an exception itself](./objc.md#exceptions).
- **The filter of an `out` parameter** compares the value after the call or, if it throws, at the time of the exception. If frooky hasn't seen a native function or an Objective-C method return, it doesn't know the value, and drops the call.

**Sources:** [`argFilter.ts`](../../frooky/agent/src/shared/hook/argFilter.ts) (the conditions), [`hookManager.ts`](../../frooky/agent/src/shared/hook/hookManager.ts) (`decodeArgs()`, the order of decoding)

## Set Values

[`set`](../set-values.md) gives the app another value than the one in the call. The method itself stays as it is: frooky replaces an argument on its way into the method, and a return value on its way back to the caller. For example:

```yaml
javaClass: java.util.Random
hooks:
  - method: nextInt
    params:
      - [int, bound, { set: 7 }]
    returns: { set: 0 }
```

The app calls `nextInt(100)`:

1. **All hooks of the method read the arguments** and check their filters. This one decodes `100`.
2. **The hooks that record the call write their values.** Here, `100` becomes `7`. The event gets both, as `originalValue` and as `value`.
3. **The original method runs** with `7`, and returns e.g. `3`.
4. **The same happens after the call.** All hooks read `3`. Then this one replaces it by `0`, which the app gets.

So every hook sees what the caller has passed and what the method has returned, whatever another hook sets. If several hooks set the same value, the last one wins.

**How the new value gets into the call** depends on how the method is hooked:

- **frooky calls the original method itself,** in a Java hook and for a [swizzled](./objc.md#swizzling) Objective-C method. The app calls frooky's replacement, which passes the new argument to the original method, and returns the new value to the app.
- **Frida runs the hook right before and right after the function,** in all other hooks. It saves the registers of the thread in memory, and loads them again after the hook. So frooky changes the saved register that has the old value, or the stack if the argument is there. Then the function, or its caller, goes on with the new value.

The second way needs care in two cases. On iOS, small arguments share a word on the stack, e.g. the ninth and the tenth `int` of a C function, so frooky only changes the bits of its own one. And a returned `float` or `double` is in a register that Frida's `replace()` doesn't change, so frooky writes this register itself.

**The new value needs memory that stays.** The app can keep a pointer that it got, e.g. the text that a hooked `getenv()` returned, also after frooky has stopped. But Frida frees the memory of a script when the script ends, and such a text was then all zeros (measured on an Android emulator). So frooky uses other memory:

| New value                                                     | Its memory                                                                                                                                 |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Text, bytes or a list behind a C pointer                      | One block from `malloc()` for all calls, which is never freed. The function may change the bytes, so frooky writes them again in each call |
| A `String` in a Swift hook                                    | Built like a text in the source code of an app, which Swift never frees                                                                    |
| An `NSString`, `NSNumber` or `NSData`                         | One object for all calls, which is never released                                                                                          |
| Any other object, e.g. an `NSArray`, and every object of Java | A new one for each call, as the app could change it                                                                                        |

**Somebody has to release a value,** but only once. Otherwise, the app loses memory or crashes:

- **Objective-C:** whoever calls a method such as `copy` or `init` [owns the result](https://clang.llvm.org/docs/AutomaticReferenceCounting.html#method-families), and releases it later. So frooky retains the new object once more for each call of such a method.
- **Swift:** the caller releases the `String` that it gets, but never sees the one that frooky has replaced. So frooky releases that one, also if it was in an `inout` parameter.

**With `direction: inout` or `out`,** a native hook passes no other pointer, but writes the bytes into the memory of the caller, see [Pointers](../set-values.md#pointers). An `inout` parameter of Swift works in the same way, as it is the address of a variable.

**Sources:**

- The values of each language: [`javaSetValue.ts`](../../frooky/agent/src/android/java/hook/javaSetValue.ts), [`nativeSetValue.ts`](../../frooky/agent/src/shared/native/hook/nativeSetValue.ts), [`objcSetValue.ts`](../../frooky/agent/src/ios/objc/hook/objcSetValue.ts), [`swiftSetValue.ts`](../../frooky/agent/src/ios/swift/hook/swiftSetValue.ts)
- [`functionListeners.ts`](../../frooky/agent/src/shared/gum/functionListeners.ts) (first read, then write), [`nativeValueChanges.ts`](../../frooky/agent/src/shared/native/hook/nativeValueChanges.ts) (`direction`), [`nativeFloatArgs.ts`](../../frooky/agent/src/shared/gum/nativeFloatArgs.ts) (registers and the stack)

## Caching

A hook runs inside a call of the app, often thousands of times per second. So frooky looks up what it can when it installs the hook, and remembers what only shows in a call:

| What                                                                                             | Kept for                                                    | Why                                                                       |
| ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- | ------------------------------------------------------------------------- |
| The decoders, the conditions of the filters, and where each argument is passed                   | The hook                                                    | A call only has to read and compare                                       |
| The decoders of [simple values](./decoders.md#decoders-of-a-hook), e.g. numbers                  | All hooks of a language, by type and limits                 | Creating a decoder takes longer than finding it again                     |
| The part of an event that names the method or function                                           | The hook                                                    | It is the same text in each event of the hook                             |
| The name of a native stack frame                                                                 | A return address, up to 10,000, until a library is unloaded | Looking up a symbol takes long, and the same callers come again and again |
| The bounds of a thread's stack, to detect [`low-stack`](../stack-traces.md#skipped-stack-traces) | A thread, up to 4,096                                       | They only have to be read once                                            |

What belongs to a hook goes with it, e.g. when a [changed hook file](#keeping-hooks-current) is loaded. What grows with the addresses and threads of the app has a limit: a new entry then takes the place of the oldest one. The rest stays as long as the agent.

Most caches use the same three functions: `cached()` keeps one value per key, `cachedByObject()` one per object, for as long as the object exists, and `lazy()` a single value, which it creates with its first use. So they all follow the same rules:

- **An error isn't kept.** The next call tries again.
- **"Not found" isn't kept for good** if a library can load later that has the class or type. To look for a type of Swift again takes long, most of all after a library has loaded. So frooky only does it when it installs hooks, and never in a hooked call.
- **All threads get the same value,** also if two of them create it at the same time: while one calls a function of the system, another one can run JavaScript.

What each hook kind keeps in addition: [native](./native.md#caching), [Java](./java.md#caching), [Objective-C](./objc.md#caching), [Swift](./swift.md#caching).

**Sources:** [`cache.ts`](../../frooky/agent/src/shared/cache.ts) (the functions above), [`baseDecoderResolver.ts`](../../frooky/agent/src/shared/decoders/framework/baseDecoderResolver.ts) (shared decoders), [`hookEvent.ts`](../../frooky/agent/src/shared/event/hookEvent.ts) (the text of an event), [`nativeStackTrace.ts`](../../frooky/agent/src/shared/gum/nativeStackTrace.ts) (the names of frames), [`unsafeContext.ts`](../../frooky/agent/src/shared/gum/unsafeContext.ts) (the bounds of a stack)
