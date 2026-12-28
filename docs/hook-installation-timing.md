# Hook Installation Timing

When frooky installs each hook, and how to install hooks earlier or later.

> [!TIP]
> [Best Practices](./best-practices.md#spawn-the-app-to-record-its-startup) says when to use `-f`, `installEarly` and `--delay`.

<!-- TOC -->

- [When frooky Installs Each Hook](#when-frooky-installs-each-hook)
- [Hook Installation on Android](#hook-installation-on-android)
  - [`targetReady`](#targetready)
  - [`installEarly`: Hook Before `targetReady`](#installearly-hook-before-targetready)
- [Delayed Hook Installation](#delayed-hook-installation)

<!-- /TOC -->

## When frooky Installs Each Hook

A hook only records the calls that happen after it is installed. Every call before that is lost, and the first ones are often the most interesting: an app checks for root or Frida, unpacks its code and sets up its keys while it starts.

**So frooky installs each hook as early as possible.** Spawn the app (`-f`) to record its startup: frooky is then in the app before its own code runs. If you attach to a running app (`-N`, `-n`, `-p` or `-F`), you only get what happens from then on.

How early a hook can be installed depends on what it hooks:

| The hook is on                                                                | Installed                                                        | What you can miss                                                                                                                                                                       |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A class or library that is already loaded                                     | Right away                                                       | Nothing after that                                                                                                                                                                      |
| Most classes and functions, while a spawned Android app starts                | At [`targetReady`](#targetready), just before the app's own code | Code that runs even earlier. This can be mitigated by [`installEarly`](#installearly-hook-before-targetready)                                                                           |
| A function of a library that loads later                                      | While the library loads, before its first code runs              | Nothing                                                                                                                                                                                 |
| A Java class from a class loader that the app creates later, e.g. of a plugin | While the class loader is created                                | Nothing                                                                                                                                                                                 |
| An Objective-C or Swift class of a framework that loads later                 | As soon as iOS has registered its classes                        | What the framework does while it loads, e.g. in `+load`. If the app loads it with `dlopen()` and not through `NSBundle`, also calls right afterwards, usually within a few milliseconds |

You don't have to do anything for this: a hook whose class or library isn't loaded yet waits, and the status bar shows it as `waiting`.

On iOS, only a jailbroken iPhone holds an app back at its start. For the Simulator and Frida Gadget, see [Timing](./ios.md#timing).

## Hook Installation on Android

Two things only exist on Android: the moment that most hooks wait for, and a setting for hooks that can't wait.

### `targetReady`

`targetReady` is frooky's name for a moment in the startup of an Android app: its class loader exists, so all of its classes can be found, but Android hasn't loaded its `Application` class yet. It is no event of Android: Frida notices when the class loader is created. Most hooks wait for it:

```mermaid
sequenceDiagram
    participant F as frooky
    participant R as Android
    participant A as The app's own code

    F->>R: Start the app, paused
    Note over F: installEarly: true
    F->>R: Let the app run
    R->>R: Start the Java runtime
    R->>A: Create the class loader and the component factory
    R->>F: The app's classes can be found
    Note over F: targetReady<br/>installEarly: false (default)
    F->>R: Go on
    R->>A: Load the Application class
    R->>A: Start the first Activity
```

- **Java hooks on classes of the app** can't be installed before, as only the app's class loader finds these classes. The same holds for hooks that search all classes: with a [class wildcard](./java-hook-declaration.md#class-wildcards), a `classLoader` or `includeSubclasses: true`.
- **Native hooks** could be installed before, but a hook on a function like `read` or `close` can deadlock the runtime while it starts.
- **Java frames in the stack traces of native hooks** are left out before, as reading them can crash the app.

Only Java hooks on a class of the framework that is named exactly, e.g. `javax.crypto.Cipher`, don't wait: frooky installs them before the app starts.

**The app waits at `targetReady`** until these hooks are installed, but for 10 seconds at most, as Android ends an app that takes longer than 15 seconds to start. After that, the app goes on, frooky installs the other hooks meanwhile and logs a warning. This only happens with thousands of hooks, e.g. for `android.**`.

**Most apps lose no events by this,** as they load their native libraries after `targetReady`. Example: [`02_calls_while_loading.yaml`](./examples/android/native/08_early_hooking/02_calls_while_loading.yaml)

### `installEarly`: Hook Before `targetReady`

Some code of an app runs before `targetReady`, and native hooks miss it by default. An example is an app that checks for tampering in a native library, which its component factory loads, and ends itself with `kill()`. This hook records the check:

```yaml
hookCollections:
  - module: libselfCheck.so
    settings:
      installEarly: true
    hooks:
      - symbol: is_tampered
        returns: int
```

What you get with and without `installEarly`, if you also use `-v` or stop the `kill()` with a [script of your own](./app-stability.md#if-the-app-ends-itself) (`-l`):

| `installEarly` | No option                            | `-v`                                 | `-l`                                    | `-l` and `-v`                           |
| -------------- | ------------------------------------ | ------------------------------------ | --------------------------------------- | --------------------------------------- |
| `false`        | 💀 App ends<br>❌ Event<br>❌ Reason | 💀 App ends<br>❌ Event<br>✅ Reason | 🟢 App goes on<br>❌ Event<br>❌ Reason | 🟢 App goes on<br>❌ Event<br>✅ Reason |
| `true`         | 💀 App ends<br>❌ Event<br>❌ Reason | 💀 App ends<br>✅ Event<br>✅ Reason | 🟢 App goes on<br>✅ Event<br>❌ Reason | 🟢 App goes on<br>✅ Event<br>✅ Reason |

- **Event:** the output has the call of `is_tampered()`. Only `installEarly: true` records it. If the app ends, it also takes `-v`, which saves the last events.
- **Reason:** frooky logs the `kill()` and its stack trace. This only depends on `-v`.

You need `installEarly` for what runs before `targetReady`:

- **The app's component factory** (`android:appComponentFactory` in the manifest), the earliest code of an app, and the libraries it loads. frooky warns if a library you hook was loaded that early, so you don't have to check first.
- **The startup of the runtime and the framework**, e.g. the files they open for the app.

It has no effect on iOS or when you attach, and other hooks don't have this setting. When you use it:

- **Give frequent libc functions a `callerFilter`**, e.g. `open`, `read` or `malloc`. Otherwise the hooks also run on the threads of the runtime and the linker, which can deadlock the app. A `not` filter isn't enough, as it lets code outside any module through. frooky warns about both.
- **Expect no Java frames** before `targetReady`, see [Skipped Stack Traces](./stack-traces.md#skipped-stack-traces).
- **Hook the loader with care.** A hook on `android_dlopen_ext` shows which libraries the app loads, but can break loads across linker namespaces.

Example: [`04_before_target_ready.yaml`](./examples/android/native/08_early_hooking/04_before_target_ready.yaml). [Native Hooks: Timing on Android](./under-the-hood/native.md#timing-on-android) in Under the Hood explains the startup in detail.

## Delayed Hook Installation

This helps if the hooks make the startup slow, if the app checks for hooks only while it starts, or if you only want the events of a later action.

**After a fixed time:** with `--delay`, the app runs normally for this many seconds. Only then does frooky search the classes and libraries and install the hooks, e.g. after 100 ms:

```bash
frooky -U -f com.example.app --delay 0.1 hooks.yaml
```

- **The app never waits for the hooks,** also if the delay ends before [`targetReady`](#targetready).
- **It applies to all hooks,** also to those with `installEarly: true`. Calls before that aren't recorded.
- **The hooks are ready a bit later than the delay,** as frooky needs time to install them, see [Hook Installation](./under-the-hood/performance.md#hook-installation).
- **Frida and frooky's script are in the app from the start,** but the script does nothing until the delay is over. With `-v`, a call that ends the app is also only logged from then on.
- **[Scripts of your own](./cli.md#custom-scripts) (`-l`) aren't delayed,** e.g. one that keeps the app from ending itself.

**At a moment that you choose:**

- **Attach later:** start the app on the device, and run frooky with `-N` when the app is where you want it. Until then, nothing of Frida is in the app, unless it contains Frida Gadget. The app can still detect a running `frida-server`.
- **Add hooks while the app runs:** with [`-w`](./cli.md#watch-mode), frooky installs a hook as soon as you add it to the hook file and save it. You can start with an empty file, i.e. `hookCollections: []`.
