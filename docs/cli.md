# Command Line

```bash
frooky [device] <app> [options] <hook file>...
frooky --validate <hook file>...
```

frooky takes the same short options as Frida to choose the device and the app, and any number of [hook files](#several-hook-files). `frooky -h` shows the options in the groups below.

<!-- TOC -->

- [Options](#options)
- [Several Hook Files](#several-hook-files)
- [While frooky Runs](#while-frooky-runs)
  - [If Nothing Is Recorded](#if-nothing-is-recorded)
- [Watch Mode](#watch-mode)
- [Hook Statistics](#hook-statistics)
- [Custom Scripts](#custom-scripts)
  - [Scripts With a Bridge](#scripts-with-a-bridge)
- [Java Without Compiled Code](#java-without-compiled-code)
- [JavaScript Runtime: QuickJS or V8](#javascript-runtime-quickjs-or-v8)

<!-- /TOC -->

## Options

**Hook files:**

| Option           | Description                                                                                                                 |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `<hook file>...` | One or more [hook files](./hook-files.md)                                                                                   |
| `-w`, `--watch`  | Apply changes of the hook files while the app runs, see [Watch Mode](#watch-mode)                                           |
| `--validate`     | Check the hook files and exit, without a device and an app, see [Validation](./hook-files.md#validation-and-autocompletion) |

**App**, exactly one of:

| Option                                   | Description                                                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `-f`, `--spawn <identifier>`             | Spawn the app, so that its startup is recorded, see [Hook Installation Timing](./hook-installation-timing.md) |
| `-N`, `--attach-identifier <identifier>` | Attach to the running app with this package name or bundle ID                                                 |
| `-n`, `--attach-name <name>`             | Attach to the process with this name                                                                          |
| `-p`, `--attach-pid <pid>`               | Attach to the process with this ID                                                                            |
| `-F`, `--attach-frontmost`               | Attach to the frontmost app                                                                                   |

To find the package name or bundle ID, use `frida-ps -Uai` of [frida-tools](https://frida.re/docs/frida-ps/), which frooky doesn't install.

**Device**, at most one of `-U`, `-D`, `-H` and `-R`:

| Option                                    | Description                                                                                                                     |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `-U`, `--usb`                             | USB device or emulator. Asks which one if several are attached                                                                  |
| `-D`, `-s`, `--device <id>`               | Device with this ID, e.g. the adb serial `emulator-5554`                                                                        |
| `-H`, `--host <host:port>`                | Remote `frida-server` or Frida Gadget, see [Security](./security.md#remote-frida-server)                                        |
| `-R`, `--remote`                          | Remote `frida-server` on the default address                                                                                    |
| `--token <token>`, `--certificate <file>` | Authentication and TLS, only for a host                                                                                         |
| None                                      | `FRIDA_DEVICE` or `FRIDA_HOST` if set, else the local device, e.g. apps in the [iOS Simulator](./ios.md#ios-simulator) on a Mac |

frooky reads the environment variables of Frida's own tools, so that you set them once for `frida`, `frida-test` and frooky. An option comes first:

| Variable                           | Instead of                                     |
| ---------------------------------- | ---------------------------------------------- |
| `FRIDA_DEVICE`                     | `-D`                                           |
| `FRIDA_HOST`                       | `-H`, if `FRIDA_DEVICE` isn't set              |
| `FRIDA_TOKEN`, `FRIDA_CERTIFICATE` | `--token` and `--certificate`, only for a host |

**Output**, see [Output Format](./output.md):

| Option                    | Description                                                                                                                                                             |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-o`, `--output <path>`   | Output file. Default: `output.ndjson` (`output.json` with `--format json`). Overwritten once the app is attached, [readable only by you](./security.md#the-output-file) |
| `--format <ndjson\|json>` | One record per line (default), or one readable JSON array                                                                                                               |
| `-e`, `--print-events`    | Also print the events to the terminal                                                                                                                                   |
| `-m`, `--minimal`         | Only the events, with their essential fields                                                                                                                            |
| `--keep-empty-fields`     | Keep empty fields. Not together with `--minimal`                                                                                                                        |
| `--frida-types`           | Write Java types in the [syntax of Frida](./hook-declaration.md#java-types)                                                                                             |

**Agent**, the part of frooky that runs in the app:

| Option                  | Description                                                                                                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-l`, `--load <script>` | Load a Frida script before the hooks, see [Custom Scripts](#custom-scripts)                                                                                                     |
| `--delay <seconds>`     | Let the app run for this time before the hooks are searched and installed, e.g. `0.5`, see [Delayed Hook Installation](./hook-installation-timing.md#delayed-hook-installation) |
| `--runtime <qjs\|v8>`   | JavaScript runtime, see [QuickJS or V8](#javascript-runtime-quickjs-or-v8)                                                                                                      |
| `--deoptimize-java`     | Android: run Java and Kotlin without compiled code, so that hooks also see the calls of short methods, see [Java Without Compiled Code](#java-without-compiled-code)            |

**General:**

| Option            | Description                                                                       |
| ----------------- | --------------------------------------------------------------------------------- |
| `-v`, `--verbose` | Info logs, and [why the session ended](./app-stability.md#if-the-app-ends-itself) |
| `-vv`, `-v -v`    | Debug logs as well, e.g. every decoded value                                      |
| `-h`, `--help`    | Show the options                                                                  |
| `--version`       | Show the versions of frooky and Frida                                             |

## Several Hook Files

Run all hook files for an app together: starting the app takes most of the time of a run, so many hook files take about as long as one.

```bash
frooky -U -f com.example.app hooks/*.yaml
```

- **Each event names its hook files** in [`hookFiles`](./output.md#hookfiles), so the output can be split by hook file, and [`session-end`](./output.md#session-end) counts the events of each hook.
- **Each hook file has its own scope for `settings` and `types`.** They don't change what the other files record, see [Settings Precedence](./hook-files.md#settings-precedence) and [Multiple Hooks on the Same Method or Function](./multiple-hooks.md).
- **Hook files that [set values](./set-values.md) and [custom scripts](#custom-scripts)** change what the app does, and so what the other hook files record: run them on their own.
- **If one hook file is invalid,** frooky doesn't start. [`--validate`](./hook-files.md#validation-and-autocompletion) shows the errors of all of them.
- **Don't start a second run on the same app and device:** `-f` restarts the app, which ends the first run. Runs on other devices or of other apps can go on at the same time, but each needs its own output file (`-o`), as all write to `output.ndjson` by default.

## While frooky Runs

A status bar at the bottom of the terminal shows the hooks and the events:

```text
 # Hooks   7 (1 waiting, 1 not found)  │  Last Event Waiting for events...   # Events       0  │  Event Rate     0/s  │  Running 00:06
```

`# Hooks` counts each hooked function and method, and each overload on its own. `waiting` counts the classes and modules that hooks wait for, `not found` the hooks whose method or function wasn't found, and `skipped` those that frooky [didn't install](#if-nothing-is-recorded). While frooky looks up the hooks, the bar shows `Loading hooks...` and then `Resolving hooks`. Warnings, e.g. for a hook that wasn't found, are printed above it. At the end, i.e. after `q` or `^C` or when the app ends, frooky prints a summary:

```text
  Stopped: stopped by user
  Hooks: 7 hooked, 1 waiting, 1 not found
  Events captured: 0
  Output written to: output.ndjson
```

The output file has the same information for tools: a [`hook-file`](./output.md#hook-file) record for each hook file, a [`hook`](./output.md#hook) record for each hook, and [`session-end`](./output.md#session-end) as its last line.

Without a terminal, e.g. in a CI job or with `> log.txt`, there is no status bar. frooky then logs one line once the hooks are installed: `Hooks ready: 7 hooked, 1 waiting, 1 not found`.

| Key       | Action                                                                                    |
| --------- | ----------------------------------------------------------------------------------------- |
| `r`       | [Reload](#watch-mode) the hook files, and retry hooks whose method or symbol wasn't found |
| `s`       | Print the [hook statistics](#hook-statistics)                                             |
| `e`       | Show or hide events in the terminal, like `-e`. The output file always gets them          |
| `q`, `^C` | Stop, and print the summary                                                               |

If the input isn't a terminal, e.g. in a CI job, there are no keys. `^C` (SIGINT) and SIGTERM, which `kill` and `timeout 60 frooky ...` send, stop frooky in the same way. The exit code is then 0. It is 1 after an error, if the app ended, or if frooky never attached, see [Records](./output.md#records).

**When frooky stops,** the app goes on without the hooks. If the app ends first, frooky stops too, and doesn't attach again when the app starts again.

### If Nothing Is Recorded

| The status bar shows                      | Why                                                                                                                                                                         | What to do                                                                                                                                                                                                                                                            |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `not found`                               | The class has no such method, or none with the declared `params`, or the module has no such symbol                                                                          | The warning above the status bar names the hook and the reason. Correct the hook, then press `r` or use [`-w`](#watch-mode)                                                                                                                                           |
| `waiting`                                 | The class or module isn't loaded yet, or its name is wrong. Or no loaded class implements the method of a Java interface                                                    | Use the part of the app that loads it. If it stays `waiting`, check the name: `s` shows what each hook waits for. The classes of some [custom class loaders](./hook-declaration.md#class-loaders) need `classLoader`                                                  |
| `skipped`                                 | frooky didn't install the hook, e.g. on a [blocked function](./app-stability.md#blocked-functions), or because of a C type that it doesn't know or a filter that can't work | The warning above the status bar says why. Correct the hook, then press `r` or use [`-w`](#watch-mode)                                                                                                                                                                |
| Hooks, but no events                      | The app didn't call the hooked method, or a filter dropped the calls                                                                                                        | Start the app with `-f` to record its startup. Hook the other overloads or a [wildcard](./hook-declaration.md#wildcards). The `Filtered` column of `s` counts dropped calls. Calls of a [short Java method](#java-without-compiled-code) can need `--deoptimize-java` |
| Hooks, but no events on an iPhone         | iOS doesn't let frooky see some calls without a jailbreak                                                                                                                   | See [Missing Events](./ios.md#missing-events)                                                                                                                                                                                                                         |
| Hooks, but no events of a part of the app | This part runs in another process, e.g. a service with `android:process`. frooky only records the process that it starts or attaches to                                     | Find its ID, e.g. with `adb shell ps -A`, and attach with `-p <pid>`                                                                                                                                                                                                  |

`-v` logs how frooky reads the hook files, resolves the hooks and [picks the decoder of a value](./decoders/README.md#how-frooky-chooses-a-decoder). `-vv` adds the contents of the hook files and every decoded value, so look for [recorded secrets](./security.md#the-output-file) before you share such a log.

## Watch Mode

With `-w`, frooky applies every change you save to a hook file while the app keeps running:

```bash
frooky -U -f com.example.app -w hooks.yaml
```

- **Unchanged hooks** stay installed, **removed hooks** are detached, and **new or changed hooks** are installed.
- **If the file is invalid** or takes the [`id`](./hook-files.md#metadata) of another hook file, frooky shows the error and keeps the previous hooks.
- **Only the hook files of the command line** are read again, also with `r`. A new file or a changed `-l` script needs a new run.
- **The output** has a [`hook-file`](./output.md#hook-file) record for each version of a hook file.
- **Without `-w`,** press `r` to reload. This also looks again for the methods and functions that weren't found, even if their hooks haven't changed. Hooks that wait for their class or library keep waiting.

## Hook Statistics

Press `s` to see what each hook does. Use it to find hooks that never fire, or that are called too often:

```text
Hook statistics
State      Overloads  Events  Filtered  Target                                       File
hooked             3      41         0  javax.crypto.Cipher.init                     hooks.yaml
hooked             -      12         0  libc.so!inet_pton                            hooks.yaml
                                          via inet_*
                                          also hooked in other.yaml
hooked             -   1,234    56,789  libc.so!open                                 hooks.yaml
waiting            -       -         -  com.example.Plugin.run                       hooks.yaml
                                          waits for Java class 'com.example.Plugin'
not found          -       -         -  libc.so!nope                                 hooks.yaml
```

| Column    | Meaning                                                                                                                                                                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| State     | `hooked`, `waiting` for its class or module, `not found` or `skipped`, see [Hook Initialization](./under-the-hood/README.md#hook-initialization)                                                                                                              |
| Overloads | Hooked overloads of the method, `-` for a native function                                                                                                                                                                                                     |
| Events    | Recorded events                                                                                                                                                                                                                                               |
| Filtered  | Calls that a `callerFilter`, `argFilter` or `returnFilter` dropped, calls of an [inherited method](./hook-declaration.md#inherited-methods) on objects of other classes, and [inner calls](./event-filters.md#overview) of a recorded one. They cost time too |
| Target    | The hooked method or function, or the declaration that waits or wasn't found                                                                                                                                                                                  |

- **`via <pattern>`**: the wildcard pattern that matched. Every matched method or function has its own row.
- **`also hooked`**: another declaration hooks the same function or overload, e.g. `also hooked via SSL_*` or `also hooked: 2 of 3 overloads via com.example.*.b*`. Its calls are in the output more than once, unless both record them in the [same way](./output.md#hookfiles). `also hooked as libc.so!memmove` is the same function under another name.

## Custom Scripts

frooky is meant to record what an app does. A hook file can [set](./set-values.md) an argument or a return value to a fixed value. For every other change, e.g. because the app refuses to run with Frida, load your own Frida script with `-l`. It runs before frooky installs its hooks:

```bash
frooky -U -f com.example.app -l unpin.js -l setup.ts hooks.yaml
```

Scripts are JavaScript (`.js`) or TypeScript (`.ts`), and run in the order of the command line. Load them with frooky and not with a second `frida` on the same app: if both hook the same Java method, they call each other until the app crashes. Only load scripts you have read or trust, see [Security](./security.md#scripts-loaded-with--l-are-code).

Typical uses are to keep an app from [ending itself](./app-stability.md#if-the-app-ends-itself), to disable certificate pinning or root detection, and to set up the environment for an analysis.

frooky runs a script in one of two ways:

| The script uses                                           | It runs                                                                          |
| --------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Only Frida's native APIs, e.g. `Interceptor` or `Process` | As its own Frida script                                                          |
| A bridge: Java (Android), Objective-C or Swift (iOS)      | Inside the frooky agent, which shares its bridge. The native APIs work there too |

### Scripts With a Bridge

```typescript
// unlock.ts
import Java from "frida-java-bridge";

Java.perform(() => {
  const MainActivity = Java.use("com.example.app.MainActivity");
  MainActivity.isPremium.implementation = () => true;
});
```

```javascript
// jailbreak.js
import ObjC from "frida-objc-bridge";

const isJailbroken = ObjC.classes.JailbreakDetector["- isJailbroken"];
isJailbroken.implementation = ObjC.implement(isJailbroken, () => 0);
```

- **Bridges:** `frida-java-bridge` on Android, `frida-objc-bridge` and `frida-swift-bridge` (preview) on iOS. A bridge of the other platform fails with `Dynamic require of "<bridge>" is not supported`.
- **Every import style works:** the default import, `import { Java } from ...`, single functions (`import { perform, use } from ...`), `import * as Java from ...`, `require(...)`, and the globals `Java`, `ObjC` and `Swift` without an import.
- **Output** of `console.log()` and `send()` is tagged with the file name, e.g. `[unlock.ts]`. It is only shown in the terminal, and isn't in the output file.
- **`rpc.exports` are ignored,** as they would replace the agent's.

> [!WARNING]
> Don't hook a Java method that your script replaces. A Java method has one replacement at a time, so the one installed later wins, and frooky warns. In a spawned app, that is the script for framework classes and frooky for the app's own classes. On iOS, frooky hooks the script's replacement and both run, if the script replaces the method while it loads.

- **On iOS, replace methods while the script loads,** not later, e.g. in a `setTimeout()`. A later replacement can end frooky's hook on the method.
- **Attach at most one `Interceptor` listener with both `onEnter` and `onLeave`** to a function that frooky hooks. With three on one function, frooky's included, Frida calls none of their `onLeave`.

On an iPhone without a jailbreak, some Frida APIs crash the app, see [What Crashes the App](./ios.md#what-crashes-the-app).

Examples: [Android](./examples/android/native/09_custom_scripts/), [iOS](./examples/ios/objc/09_custom_scripts/) with the Objective-C bridge. [User Scripts](./under-the-hood/runtime.md#user-scripts) in Under the Hood explains how frooky loads a script.

## Java Without Compiled Code

On Android, a Java hook can [miss the calls of a short method](./hook-declaration.md#limits-of-java-hooks), as the compiled code of its caller has a copy of it. With `--deoptimize-java`, ART, the Java runtime of Android, interprets all Java and Kotlin code of the app and of Android instead. Then these calls are recorded too:

```bash
frooky -U -f com.example.app --deoptimize-java hooks.yaml
```

- **The app gets slower.** In a test on emulators with Android 15 and 16, Java code that sorts a list or fills a map took about 30 to 100 times as long. Native code, e.g. that of a cipher, took the same time. So use the option only if calls are missing.
- **It applies to the whole app** until the app ends, also after frooky has stopped. Restart the app to get its speed back.
- **Native functions** aren't affected. The compiler of a library copies short functions too, and nothing can undo this in the app.
- **On iOS,** frooky stops with an error, as there is no ART.

## JavaScript Runtime: QuickJS or V8

Frida runs the agent and [your scripts](#custom-scripts) in QuickJS (`--runtime qjs`, the default) or V8 (`--runtime v8`).

|                                                                            | QuickJS     | V8                                                     |
| -------------------------------------------------------------------------- | ----------- | ------------------------------------------------------ |
| Start and memory                                                           | Fast, small | Slower, more memory                                    |
| Use of the hooked thread's stack                                           | More        | Less, so low-level hooks overflow it less often        |
| Hooks on `memset` and `clock_gettime`                                      | ✅          | ❌ [Blocked](./app-stability.md#blocked-functions)     |
| iOS Simulator                                                              | ✅          | ❌ frooky stops with an error, as V8 would end the app |
| [Crash reporter](./app-stability.md#if-the-app-is-slow-freezes-or-crashes) | ✅          | ❌                                                     |

Switch to V8 if hooks on low-level functions or deep native call stacks crash the app with `SIGSEGV` / `SEGV_ACCERR`, or for demanding scripts and large values. See [JavaScript Runtimes](./under-the-hood/runtime.md#javascript-runtimes) in Under the Hood.
