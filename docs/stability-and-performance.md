# Stability and Performance

How to write hook files that keep the app stable and fast, and what to do if it gets slow, crashes or closes.

<!-- TOC -->

- [Rules for a Good Hook File](#rules-for-a-good-hook-file)
- [Low-Level Functions](#low-level-functions)
- [Blocked Functions](#blocked-functions)
- [If the App Is Slow, Freezes or Crashes](#if-the-app-is-slow-freezes-or-crashes)
- [If the App Ends Itself](#if-the-app-ends-itself)

<!-- /TOC -->

## Rules for a Good Hook File

This hook file records which of its own files an app opens. `open` is called all the time, so everything that isn't needed is left out:

```yaml
hookCollections:
  - module: libc.so
    settings:
      callerFilter: { equals: libapp.so } # only calls from the app's own library
    hooks:
      - symbol: open # one function, not a pattern such as "open*"
        params:
          - [const char *, path, { argFilter: { startsWith: /data/ } }]
```

1. **Hook as few functions and methods as possible,** and rather one that the app calls rarely. A pattern such as `"*"` can hit one that is called thousands of times per second. Thousands of hooks also make an Android app start later, as it [waits for them](./hook-installation-timing.md#targetready).
2. **Filter by what is cheapest:** a [`callerFilter`](./event-filters.md#filter-by-caller) in native, Objective-C and Swift hooks, an [`argFilter`](./event-filters.md#argument-filters) in Java hooks.
3. **Record [stack traces](./stack-traces.md) only where you need them,** and together with a filter.
4. **Declare only the parameters you look at** in native hooks, as decoding a value takes time.
5. **Limit large values** with [`maxLength` and `maxItems`](./decoders/settings.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values).
6. **Check the result:** press `s` while frooky runs to see [which hook has the most calls](./cli.md#hook-statistics).

[Tips for Optimal Performance](./performance.md#tips-for-optimal-performance) has the measured time that each of these saves.

## Low-Level Functions

Everything in the process calls functions such as `open`, `read`, `write`, `malloc`, `free` or `memcpy`, also the system itself. A hook on them can cause:

- **Crashes:** they often run on small stacks (512KB-1MB) or in signal handlers (32-64KB), which the hook or a stack walk can overflow (`SIGSEGV` / `SEGV_ACCERR`).
- **Freezes:** `javaStackTrace` in a native hook enters the Java VM. If the caller holds a lock that the VM waits for, the app stops responding.
- **A slow app,** as thousands of calls per second add up.

So for these functions:

1. **Set a `callerFilter`** to the app's own libraries, e.g. `{ equals: libapp.so }`.
2. **Leave stack traces off.**
3. **Leave [`installEarly`](./hook-installation-timing.md#installearly-hook-before-targetready) off** (Android), unless you need it.
4. **Add an `argFilter`**, e.g. `{ startsWith: /data/ }` on a path. It is checked before a stack trace is captured.
5. **Try [V8](./cli.md#javascript-runtime-quickjs-or-v8)** (`--runtime v8`), which uses less of the stack.

Example: [`03_low_level_functions.yaml`](./examples/android/native/05_hook_settings/03_low_level_functions.yaml)

## Blocked Functions

Some hooks always break the app. frooky skips them, or leaves out their stack traces, and logs a warning.

**Native functions:**

| Function                                     |  Platforms   | Blocked       | Why                                                                                                                                             |
| -------------------------------------------- | :----------: | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `pthread_getspecific`, `pthread_setspecific` | Android, iOS | Hook          | Frida uses them itself, so the app hangs                                                                                                        |
| `mmap`, `mmap64`                             | Android, iOS | Hook          | Frida's memory allocator calls it itself while it holds its lock, so the app can hang. Hook `open` or `openat` to see which files the app opens |
| `munmap`                                     | Android, iOS | Hook          | As for `mmap`                                                                                                                                   |
| `mremap`                                     |   Android    | Hook          | As for `mmap`                                                                                                                                   |
| `dlopen` (`libdl.so`)                        |   Android    | Hook          | The hook changes the caller's address, so the linker picks the wrong namespace and loads fail                                                   |
| `memset`, `clock_gettime`                    | Android, iOS | Hook, with V8 | V8 calls them while it runs a hook, so the app crashes (`SIGTRAP`)                                                                              |
| `sigprocmask`                                |   Android    | Stack traces  | ART calls it where a stack walk crashes the app (`SIGSEGV`)                                                                                     |

Except for `dlopen`, these are the functions of the C library. They were measured on Android and are blocked on iOS as a precaution. frooky doesn't detect them in a hook by `offset`.

**Java methods**, with all overloads unless one is named:

| Method                                                                             | Why                                                                       | Hook instead                                  |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | --------------------------------------------- |
| `java.lang.String.$init`                                                           | ART replaces these constructors, so the hook never runs or aborts the app | `newStringFrom*` of `java.lang.StringFactory` |
| `java.lang.Object.$init`                                                           | Runs on every allocation, which destabilizes ART                          |                                               |
| `java.lang.Object.getClass`                                                        | frida-java-bridge calls it itself, so the hook recurses endlessly         |                                               |
| `java.lang.Class.forName(java.lang.String)`                                        | The caller changes, so it doesn't find the app's classes                  | The overload with a `ClassLoader`             |
| `java.lang.System.loadLibrary`, `java.lang.Runtime.loadLibrary(java.lang.String)`  | The caller changes, so it doesn't find the app's libraries                |                                               |
| `java.lang.System.load`, `java.lang.Runtime.load(java.lang.String)`                | The caller changes, so the app can't call the library's native methods    |                                               |
| `newUpdater` of the `Atomic*FieldUpdater` classes in `java.util.concurrent.atomic` | The caller changes, so it throws on private fields                        |                                               |
| `dalvik.system.VMStack.getStackClass2`, `sun.reflect.Reflection.getCallerClass`    | They return the wrong caller because of the hook                          |                                               |

A hook on every overload, e.g. `- forName`, only leaves out the blocked one.

[Blocked Native Functions](./under-the-hood/native.md#danger-zone-blocked-native-functions) and [Blocked Java Methods](./under-the-hood/java.md#danger-zone-blocked-java-methods) in Under the Hood explain each one.

## If the App Is Slow, Freezes or Crashes

| The app ...                             | Likely cause                                                                                          | What to do                                            |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| is slow                                 | A hook is called too often                                                                            | Press `s` to find it, then add a filter or remove it  |
| freezes                                 | A hook on a [low-level function](#low-level-functions), often with `javaStackTrace` or `installEarly` | Turn both off, and add a `callerFilter`               |
| freezes on iOS while it loads a library | A rare [deadlock in Frida](./ios.md#timing), with `-v` or `nativeStackTrace`                          | Restart the app                                       |
| crashes                                 | A hook that frooky names in its log, see below                                                        | Remove this hook, or its stack trace                  |
| closes without a crash                  | It ended itself                                                                                       | See [If the App Ends Itself](#if-the-app-ends-itself) |

If you can't tell which hook it is, run half of them, then half of the half that fails.

**If native code crashes the app** (`SIGSEGV`, `SIGBUS`, `SIGABRT`, `SIGILL` or `SIGFPE`), frooky logs the reason, the backtrace and the hooks involved:

- **If the crash is in a hooked function or method**, frooky names the hook, e.g. `libfoo.so+0x1a2b4` or `-[NSUserDefaults setObject:forKey:]`. Otherwise it names the hooks in the modules on the crashing stack.
- **An access violation** is only reported if it happens in a module with a hook, as ART causes and handles many itself. On iOS, hooked methods are often in system frameworks, so one that is handled there is reported too.
- **Java hooks** aren't named, and a Java exception isn't a native crash. On Android, `adb logcat -d -b crash` has the full report.
- **With V8**, frooky names no hooks. Frida still reports the signal.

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
- **The app ends slightly later,** usually by about 20 ms for a call from Java code and 400 ms for one from native code, at most 1 s. Meanwhile, frooky saves the last events. The app can detect this, as it can any native hook.
- **A hook on the ending call itself**, e.g. `Process.killProcess()`, records no event, as the call never returns.
- **More details:** the last record of the output file, [`session-end`](./output.md#session-end), has the reason too. `-vv` adds the full crash report, the last message of the agent and the calls that failed.

**To let the app go on,** stop the call, or better the check before it, with a [script of your own](./cli.md#custom-scripts):

```javascript
// block_kill.js: the app's kill() returns without ending the app
const kill = Process.getModuleByName("libc.so").getExportByName("kill"); // On iOS: Module.getGlobalExportByName("kill")
Interceptor.replace(kill, new NativeCallback(() => 0, "int", ["int", "int"]));
```

```bash
frooky -U -f com.example.app -v -l block_kill.js hooks.yaml
```

Don't hook a Java method that your script overrides: only one of the two replacements runs, and if it is frooky's, the app ends itself again, see [Scripts With a Bridge](./cli.md#scripts-with-a-bridge).

What you get with each option, if you spawn the app with `-f`:

| The app ends itself                                                                                           | No option                            | `-v`                                 | `-l`                                    | `-l` and `-v`                           |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------ | --------------------------------------- | --------------------------------------- |
| **Before [`targetReady`](./hook-installation-timing.md#targetready)** (Android), in native code               | 💀 App ends<br>❌ Event<br>❌ Reason | 💀 App ends<br>❌ Event<br>✅ Reason | 🟢 App goes on<br>❌ Event<br>❌ Reason | 🟢 App goes on<br>❌ Event<br>✅ Reason |
| **The same, with [`installEarly: true`](./hook-installation-timing.md#installearly-hook-before-targetready)** | 💀 App ends<br>❌ Event<br>❌ Reason | 💀 App ends<br>✅ Event<br>✅ Reason | 🟢 App goes on<br>✅ Event<br>❌ Reason | 🟢 App goes on<br>✅ Event<br>✅ Reason |
| **Later,** while it starts or runs                                                                            | 💀 App ends<br>❌ Event<br>❌ Reason | 💀 App ends<br>✅ Event<br>✅ Reason | 🟢 App goes on<br>✅ Event<br>❌ Reason | 🟢 App goes on<br>✅ Event<br>✅ Reason |

- **Event:** the output has the hooked calls right before the end. Without `-v`, they are lost if the app ends, as frooky sends events in batches.
- **Reason:** frooky logs the call that ends the app, also if your script stops it. If the script stops the check instead, the app never makes this call, so there is nothing to log.
- **On iOS,** `-f` only holds the app back at its start on a jailbroken iPhone, or if a [Frida Gadget waits for frooky](./ios.md#apps-that-wait-for-frooky).
