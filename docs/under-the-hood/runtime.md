# Under the Hood: Scripts and Runtimes

How frooky loads your own scripts, what differs between the JavaScript runtimes, which code of the agent is compiled C, and what happens when frooky detaches.

> [!NOTE]
> **Optional reading.** You don't need this page to use frooky, to write hook files or to read the output: the pages of the [documentation index](../README.md) have all you need for that.

<!-- TOC -->

- [User Scripts](#user-scripts)
- [JavaScript Runtimes](#javascript-runtimes)
- [Compiled C Code](#compiled-c-code)
- [Detaching](#detaching)

<!-- /TOC -->

## User Scripts

Each script passed with `-l` is compiled with Frida's compiler (`frida.Compiler`) into one IIFE, also a `.js` file. The bridges (`frida-java-bridge`, `frida-objc-bridge`, `frida-swift-bridge`) are left as externals, so their imports become `require()` calls.

The scripts are loaded in the order of the command line, after the agent's script is loaded and before it is initialized. Where a script runs depends on the bridges it uses:

1. **In the agent's script,** if it uses a bridge that the agent of the target platform provides (the `loadUserScript` RPC, `Script.evaluate()`). The host decides this with `uses_agent_bridge()` and the platform that `detect_platform()` found on attaching:
   - On Android, a script that imports `frida-java-bridge` or uses the global `Java`.
   - On iOS, a script that imports `frida-objc-bridge` or `frida-swift-bridge` or uses the global `ObjC` or `Swift`.
2. **As its own Frida script,** with its own JS lock, in every other case. Its imports of a bridge stay `require()` calls, which fail there (`Dynamic require of "frida-objc-bridge" is not supported`), e.g. a script that imports `frida-objc-bridge` on Android.

A script that runs in the agent's script gets:

- **The agent's bridges,** wrapped in a Proxy that supports default (`import Java`), named (`import { Java }`), bound method (`import { perform, use }`), and CommonJS imports.
- **Its own `console`, `send` and `rpc`:** its output goes to the host tagged with its name, and its `rpc.exports` don't replace the agent's.

**Why scripts share the agent's Java bridge:** frida-java-bridge doesn't support two copies of itself replacing the same method. Each copy only knows its own replacements, so a call of the original from one copy's replacement runs the other copy's, and back, until the stack overflows.

`Java.perform()` in a spawned app replaces `ActivityThread.handleBindApplication()`, so with a second bridge, a script calling `Java.perform()` would crash every spawned app.

With one bridge, a method has one replacement: the one installed later replaces the other. frooky warns about this twice:

- when it loads a `-l` script that uses `frida-java-bridge`
- when it installs a hook on a method that is already hooked (`method.implementation !== null`)

**On iOS,** `loadUserScript` does the same for `frida-objc-bridge` (always) and `frida-swift-bridge` (preview, if the script mentions `Swift`, which loads the agent's Swift bridge), so a script and the agent share the classes and replaced methods. A script of its own couldn't import the bridges at all.

frooky doesn't warn on iOS, as the order decides what happens to a method that a script replaces too (`method.implementation = ...`):

- **The script replaces it while it loads:** both run. The agent reads the implementation (IMP) of an Objective-C method when it installs the hook, after the `-l` scripts have run, so it hooks the script's replacement.
- **The script replaces it later,** e.g. in a `setTimeout()`: it replaces a hook that frooky swizzled (where the Interceptor can't patch the method). It bypasses one that frooky attached with the Interceptor, unless the replacement calls the original.

**Sources:**

- [`config.py`](../../frooky/runner/config.py) (`compile_user_script()`, `AGENT_BRIDGES`, `uses_agent_bridge()`, `load_user_scripts()`)
- [`userScript.ts`](../../frooky/agent/src/shared/userScript.ts) (`runUserScript()`)
- [`entryPoint.ts`](../../frooky/agent/src/shared/entryPoint.ts), [`android/platform.ts`](../../frooky/agent/src/android/platform.ts), [`ios/platform.ts`](../../frooky/agent/src/ios/platform.ts) (`loadUserScript`)
- [`javaHookManager.ts`](../../frooky/agent/src/android/java/hook/javaHookManager.ts) (install-time warning for already-hooked methods)

## JavaScript Runtimes

Frida runs the agent and the user scripts in QuickJS (default) or V8 (`--runtime v8`). A hook's JavaScript code runs on the thread that called the hooked function:

- **QuickJS** interprets the code on that thread's native stack, so deep JavaScript calls, e.g. while decoding nested values, use the app thread's stack. On a thread with a small stack or on a signal stack, this can overflow it.
- **V8** keeps more of its state on its own heap and uses less of the calling thread's stack. It needs more memory and starts slower. It calls `memset` and `clock_gettime` itself while it runs a hook, so hooks on them are [blocked](./native.md#danger-zone-blocked-native-functions), and the [crash reporter](./events.md#crash-reporter) is off.

## Compiled C Code

In a few places, frooky compiles C code in the app's process with Frida's `CModule`, where JavaScript would be too slow or must not run. On an iPhone without a jailbreak, `new CModule()` ends the app instead of throwing an error. So each place compiles with `compileCModule()`, which throws there without compiling, and then uses a replacement in JavaScript:

| C code                                                                                                                           | Why C                                                                                                               | Where it can't be compiled                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| The `callerFilter` of native and Objective-C hooks (`NativeFilteredListener`)                                                    | A dropped call never enters JavaScript, see [Performance](../performance.md#hook-execution)                         | The JS listener checks the filter, see [Which Listener a Function Gets](./native.md#which-listener-a-function-gets)                         |
| The `callerFilter` of Java hooks (`JavaNativeCallerFilter`)                                                                      | A dropped call never enters JavaScript, see [Performance](../performance.md#dropped-calls)                          | Android only. If compiling fails, JavaScript checks the filter, see [Checking Callers in C](./java.md#checking-callers-in-c)                |
| The filter and the wait of the [self-termination reporter](./events.md#self-termination-reporter)                                | A forked child must not enter JavaScript                                                                            | `watchInJs()`, only on an iPhone without a jailbreak, whose apps can't fork. If compiling fails elsewhere, frooky warns and reports nothing |
| The index of Objective-C subclasses (`includeSubclasses`, overriding subclasses)                                                 | Built in about 7 ms instead of 110 ms for 100,000 classes in the iOS Simulator, again whenever their number changes | The same index in JavaScript                                                                                                                |
| Scanning ART's loaded `mirror::Class` table and in-memory DEX `class_def_item` tables (Android)                                  | Finds Java subclasses and interface implementations in milliseconds without loading classes or running `<clinit>`   | Android only, where it always compiles                                                                                                      |
| The hook of `dl_iterate_phdr()` for [C++ exceptions](./native.md#c-exceptions-on-android) that leave a hooked function (Android) | A C++ exception calls it for each address on the stack, and only one that no module has enters JavaScript           | Android only, where it always compiles                                                                                                      |
| Reading the pages of an `ArtMethod` before a Java hook patches it (Android 15+)                                                  | A fault in JavaScript throws an error, one in native code is handled by ART                                         | Android only, where it always compiles                                                                                                      |

[frooky on iOS](../ios.md#features-that-work-differently) says what changes for the user.

**Sources:**

- [`cModule.ts`](../../frooky/agent/src/shared/gum/cModule.ts) (`compileCModule()`, `cModuleUnavailableReason()`)
- [`nativeFilteredListener.ts`](../../frooky/agent/src/shared/gum/nativeFilteredListener.ts), [`selfTermination.ts`](../../frooky/agent/src/shared/gum/selfTermination.ts), [`objcSubclasses.ts`](../../frooky/agent/src/ios/objc/objcSubclasses.ts), [`javaSubclasses.ts`](../../frooky/agent/src/android/java/javaSubclasses.ts), [`javaBridgeWorkarounds.ts`](../../frooky/agent/src/android/java/javaBridgeWorkarounds.ts), [`interceptorWorkarounds.ts`](../../frooky/agent/src/shared/gum/interceptorWorkarounds.ts)

## Detaching

When frooky exits, the host calls `prepareDetach` before it unloads the agent. Each hook manager prepares its own unload (`HookManager.prepareDetach()`):

- **Java:** reverts every hooked overload and waits up to 3s until no thread is inside a replacement, as unloading the agent would free them all at once (see [Java Hooks: Unhooking](./java.md#unhooking)). It hooks no overload afterwards.
- **Objective-C, swizzled methods:** points each one at its original implementation again and waits up to 3s until no thread is inside frooky's `NativeCallback` of it, as unloading the agent frees the callbacks (see [Objective-C Hooks: Swizzling](./objc.md#swizzling)). It swizzles no method afterwards.
- **Everything else** (native, Swift, and Objective-C hooks with the Interceptor): nothing. Frida detaches the Interceptor listeners when the script unloads.

Then `FrookyAgent` records the calls that an [exception](./objc.md#exceptions) left, flushes the pending logs and the queued events, and stops the event sender.

When the script unloads, Frida waits for every call of a function hooked with the Interceptor, which takes as long as e.g. a `recv()` waits for data. One that an exception left can keep it waiting forever, as Frida only notices the end of such a call when the thread later calls another hooked function further up the stack. All events are written by then, so the host waits up to 3s. Frida goes on in the app without it.

Values that [`set`](../set-values.md#when-frooky-stops) gave the app aren't taken back. The app can keep a pointer to them, and Frida frees the memory of `Memory.alloc()` when the script unloads, so frooky allocates the bytes behind a pointer and the text of a Swift `String` with `malloc()` and never frees them.

**Sources:**

- [`FrookyAgent.ts`](../../frooky/agent/src/FrookyAgent.ts) (`prepareDetach()`)
- [`javaHookManager.ts`](../../frooky/agent/src/android/java/hook/javaHookManager.ts) (`prepareDetach()`)
- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts) (`prepareDetach()`), [`objcSwizzle.ts`](../../frooky/agent/src/ios/objc/hook/objcSwizzle.ts) (`restoreAll()`)
- [`nativeSetValue.ts`](../../frooky/agent/src/shared/native/hook/nativeSetValue.ts) (`bytesSource()`)
