# frooky and App Stability

Which functions need special care or can't be hooked, and what to do if the app gets slow, crashes or closes. The rules for a fast and stable hook file are in [Best Practices](./best-practices.md#keep-the-app-fast-and-stable).

<!-- TOC -->

- [Low-Level Functions](#low-level-functions)
- [Blocked Functions](#blocked-functions)
- [If the App Is Slow, Freezes or Crashes](#if-the-app-is-slow-freezes-or-crashes)
- [If the App Ends Itself](#if-the-app-ends-itself)
- [How frooky Is Tested](#how-frooky-is-tested)

<!-- /TOC -->

## Low-Level Functions

Everything in the process calls functions such as `open`, `read`, `write`, `malloc`, `free` or `memcpy`, also the system itself. A hook on them can cause:

- **Crashes:** they often run on small stacks (512 KB to 1 MB) or in signal handlers (32-64 KB), which the hook or a stack walk can overflow (`SIGSEGV` / `SEGV_ACCERR`).
- **Freezes:** `javaStackTrace` in a native hook enters the Java VM. If the caller holds a lock that the VM waits for, the app stops responding. On Android, a hook on `write` can freeze the app too, as Frida calls `write` itself while it holds a lock. frooky warns if the hook has no `callerFilter`: `{ matches: . }` leaves out the calls of Frida, whose code is in no module.
- **A slow app,** as thousands of calls per second add up.

So for these functions:

1. **Set a `callerFilter`** to the app's own libraries, e.g. `{ equals: libapp.so }`.
2. **Leave stack traces off.**
3. **Leave [`installEarly`](./hook-installation-timing.md#installearly-hook-before-targetready) off** (Android), unless you need it.
4. **Add an `argFilter`,** e.g. `{ startsWith: /data/ }` on a path. It is checked before a stack trace is captured.
5. **Try [V8](./cli.md#javascript-runtime-quickjs-or-v8)** (`--runtime v8`), which uses less of the stack.

See [`03_low_level_functions.yaml`](./examples/android/native/05_hook_settings/03_low_level_functions.yaml).

## Blocked Functions

Some hooks always break the app. frooky skips them, or leaves out their stack traces, and logs a warning.

**Native functions:**

| Function                                     |  Platforms   | Blocked       | Why                                                                                                                                                                                                                                                                        |
| -------------------------------------------- | :----------: | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pthread_getspecific`, `pthread_setspecific` | Android, iOS | Hook          | Frida uses them itself, so the app hangs                                                                                                                                                                                                                                   |
| `mmap`, `mmap64`                             | Android, iOS | Hook          | Frida's memory allocator calls it itself while it holds its lock, so the app can hang. Hook `open` or `openat` to see which files the app opens                                                                                                                            |
| `munmap`                                     | Android, iOS | Hook          | As for `mmap`                                                                                                                                                                                                                                                              |
| `mremap`                                     |   Android    | Hook          | As for `mmap`                                                                                                                                                                                                                                                              |
| `dlopen` (`libdl.so`)                        |   Android    | Hook          | The hook changes the caller's address, so the linker picks the wrong namespace and loads fail. To see which libraries the app loads with `System.loadLibrary()`, hook `android_dlopen_ext` [with care](./hook-installation-timing.md#installearly-hook-before-targetready) |
| `memset`, `clock_gettime`                    | Android, iOS | Hook, with V8 | V8 calls them while it runs a hook, so the app crashes (`SIGTRAP`)                                                                                                                                                                                                         |
| `sigprocmask`                                |   Android    | Stack traces  | ART calls it where a stack walk crashes the app (`SIGSEGV`)                                                                                                                                                                                                                |

Except for `dlopen`, these are the functions of the C library. frooky doesn't detect them in a hook by `offset`. The problems were measured on Android. On iOS, frooky blocks the functions as a precaution.

**Java methods**, with all overloads unless one is named:

| Method                                                                             | Why                                                                       | Hook instead                                                 |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `java.lang.String.$init`                                                           | ART replaces these constructors, so the hook never runs or aborts the app | `newStringFrom*` of `java.lang.StringFactory`                |
| `java.lang.Object.$init`                                                           | Runs on every allocation, which destabilizes ART                          | -                                                            |
| `java.lang.Object.getClass`                                                        | `frida-java-bridge` calls it itself, so the hook recurses endlessly       | -                                                            |
| `java.lang.Class.forName(java.lang.String)`                                        | The caller changes, so it doesn't find the app's classes                  | The overload with a `ClassLoader`                            |
| `java.lang.System.loadLibrary`, `java.lang.Runtime.loadLibrary(java.lang.String)`  | The caller changes, so it doesn't find the app's libraries                | The native function `android_dlopen_ext`, see `dlopen` above |
| `java.lang.System.load`, `java.lang.Runtime.load(java.lang.String)`                | The caller changes, so the app can't call the library's native methods    | The native function `android_dlopen_ext`, see `dlopen` above |
| `newUpdater` of the `Atomic*FieldUpdater` classes in `java.util.concurrent.atomic` | The caller changes, so it throws on private fields                        | -                                                            |
| `dalvik.system.VMStack.getStackClass2`, `sun.reflect.Reflection.getCallerClass`    | They return the wrong caller because of the hook                          | -                                                            |

A hook on every overload, e.g. `- forName`, only leaves out the blocked one.

[Blocked Native Functions](./under-the-hood/native.md#danger-zone-blocked-native-functions) and [Blocked Java Methods](./under-the-hood/java.md#danger-zone-blocked-java-methods) in Under the Hood explain each one.

## If the App Is Slow, Freezes or Crashes

| The app ...                             | Likely cause                                                                                                  | What to do                                                                             |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| is slow                                 | A hook is called too often                                                                                    | Press [`s`](./cli.md#hook-statistics) to find it, then add a filter or remove the hook |
| freezes                                 | A hook on a [low-level function](#low-level-functions), often with `javaStackTrace` or `installEarly`         | Turn both off, and add a `callerFilter`                                                |
| freezes on iOS while it loads a library | A rare [deadlock in Frida](./ios.md#timing), with `-v` or `nativeStackTrace`                                  | Restart the app                                                                        |
| crashes                                 | A hook that frooky names in its log, see below                                                                | Check its `offset` and `params`, turn off its stack trace, or remove it                |
| closes on an iPhone without a jailbreak | An exception that leaves a function with a native or Swift hook, or a script (`-l`) that creates machine code | See [What Crashes the App](./ios.md#what-crashes-the-app)                              |
| closes without a crash                  | It ended itself                                                                                               | See [If the App Ends Itself](#if-the-app-ends-itself)                                  |

If you can't tell which hook it is, run half of them, then half of the half that fails. If the app also fails with a file that only has `hookCollections: []`, no hook is the cause: compare the [versions of Frida](./android.md#requirements), or see [If the App Ends Itself](#if-the-app-ends-itself).

**If frooky warns that it doesn't know this build of ART,** the Java runtime of Android, the warning says what can go wrong with Java hooks on this device. Hooks that work are fine to use. Please [open an issue](https://github.com/frooky-org/frooky/issues) with the version in the warning.

**If an Android app crashes before the hooks are ready,** frooky names the build of ART in its summary. Start the app without frooky: if it doesn't crash then, frooky may not support this build yet. Please open an issue with the version.

**If native code crashes the app** (`SIGSEGV`, `SIGBUS`, `SIGABRT`, `SIGILL` or `SIGFPE`), frooky logs the reason, the backtrace and the hooks involved:

- **If the crash is in a hooked function or method,** frooky names the hook, e.g. `libfoo.so+0x1a2b4` or `-[NSUserDefaults setObject:forKey:]`. Otherwise it names the hooks in the modules on the crashing stack.
- **Some frames of the backtrace can be wrong,** as Frida guesses them from what is on the stack.
- **An access violation** is only reported if it happens in a module with a hook, as ART causes and handles many itself. On iOS, hooked methods are often in system frameworks, so one that is handled there is reported too.
- **Java hooks** aren't named, and a Java exception isn't a native crash. On Android, `adb logcat -d -b crash` has the full report.
- **With V8,** frooky names no hooks. Frida still reports the signal.

[Crash Reporter](./under-the-hood/events.md#crash-reporter) in Under the Hood explains how this works.

## If the App Ends Itself

Some apps close when they detect Frida, a rooted device or a changed app. With `-v`, frooky logs the call that ended the app and its stack trace:

```text
INFO   The app tries to end itself: kill(19240, SIGKILL)
       Java stack trace:
         android.os.Process.sendSignal (Process.java:-2)
         android.os.Process.killProcess (Process.java:1377)
         org.owasp.mastestapp.MastgTest.<init> (MastgTest.kt:22)
         ...
INFO   Session detached: process-terminated (pid 19240), 1.2 s after spawn, 0.6 s after hooks ready
INFO   No crash reported by Frida or the agent
```

The code in the stack trace ended the app, but the log doesn't say what it detected. To find out, hook what the app may check, e.g. the files it reads.

- **What is reported:** `kill`, `tgkill`, `raise`, `exit`, `_exit`, `_Exit` and `quick_exit` of the C library, which `Process.killProcess()`, `System.exit()` and Swift's `exit()` end up in. An uncaught Java exception is reported too, and has `RuntimeInit$KillApplicationHandler` in its stack trace.
- **What isn't:** direct system calls, and apps ended by the system or another process. On an iPhone without a jailbreak, only calls from the app's own binaries are reported, see [frooky on iOS](./ios.md#features-that-work-differently).
- **The app ends slightly later,** usually by about 20 ms for a call from Java code and 400 ms for one from native code, at most 1 s. Meanwhile, frooky saves the last events. The app can detect this, like any native hook.
- **A hook on the call that ends the app,** e.g. `Process.killProcess()`, records no event, as this call never returns, see [Calls Without an Event](./output.md#calls-without-an-event).
- **More details:** the last record of the output file, [`session-end`](./output.md#session-end), says that the app is gone (`process-terminated`), but not which call ended it. `-vv` adds the full crash report, the last message of the agent, i.e. of the part of frooky that runs in the app, and which calls of frooky to it failed.

**To let the app go on,** stop the call, or better the check before it, with a [script of your own](./cli.md#custom-scripts):

```javascript
// block_kill.js: the app's kill() returns without ending the app
const kill = Process.getModuleByName("libc.so").getExportByName("kill"); // On iOS: Module.getGlobalExportByName("kill")
Interceptor.replace(kill, new NativeCallback(() => 0, "int", ["int", "int"]));
```

```bash
frooky -U -f com.example.app -v -l block_kill.js hooks.yaml
```

Don't hook a Java method that your script replaces: only one of the two replacements runs, and if it is frooky's, the app ends itself again, see [Scripts With a Bridge](./cli.md#scripts-with-a-bridge).

What you get with each option, if you spawn the app with `-f`:

| The app ends itself                                                                                           | No option                            | `-v`                                 | `-l`                                    | `-l` and `-v`                           |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------ | --------------------------------------- | --------------------------------------- |
| **Before [`targetReady`](./hook-installation-timing.md#targetready)** (Android), in native code               | 💀 App ends<br>❌ Event<br>❌ Reason | 💀 App ends<br>❌ Event<br>✅ Reason | 🟢 App goes on<br>❌ Event<br>❌ Reason | 🟢 App goes on<br>❌ Event<br>✅ Reason |
| **The same, with [`installEarly: true`](./hook-installation-timing.md#installearly-hook-before-targetready)** | 💀 App ends<br>❌ Event<br>❌ Reason | 💀 App ends<br>✅ Event<br>✅ Reason | 🟢 App goes on<br>✅ Event<br>❌ Reason | 🟢 App goes on<br>✅ Event<br>✅ Reason |
| **Later,** while it starts or runs                                                                            | 💀 App ends<br>❌ Event<br>❌ Reason | 💀 App ends<br>✅ Event<br>✅ Reason | 🟢 App goes on<br>✅ Event<br>❌ Reason | 🟢 App goes on<br>✅ Event<br>✅ Reason |

- **Event:** the output has the hooked calls right before the end. Without `-v`, they are lost if the app ends, as frooky sends events in batches.
- **Reason:** frooky logs the call that ends the app, also if your script stops it. If the script stops the check instead, the app never makes this call, so there is nothing to log.
- **On iOS,** `-f` only holds the app back at its start on a jailbroken iPhone, or if a [Frida Gadget waits for frooky](./ios.md#apps-that-wait-for-frooky).

## How frooky Is Tested

Two [benchmarks](./develop.md#benchmarks) check that apps survive frooky, on emulators, the Simulator and an iPhone:

- **Under load:** four threads call hooked functions without a break, also `open`, `read`, `malloc` and `HashMap.put()`. Meanwhile, hooks are removed and installed again, libraries load, threads end and hooked functions throw. The app has to survive, no event may get lost unless the [event queue](./output.md#calls-without-an-event) is full, and no thread may wait longer than 2 seconds.
- **While the app starts** (Android): with hundreds of hooks on Java classes and native libraries, with and without `installEarly`.

They use small test apps and don't cover every app, so a hook on a [low-level function](#low-level-functions) is still a risk.
