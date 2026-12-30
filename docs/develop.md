# Development

How to build, extend and test frooky.

<!-- TOC -->

- [Requirements](#requirements)
- [Setup](#setup)
  - [Devcontainer (Recommended)](#devcontainer-recommended)
  - [Local](#local)
- [Writing a Decoder](#writing-a-decoder)
- [Testing](#testing)
  - [Test Setup](#test-setup)
    - [Require a Token and TLS](#require-a-token-and-tls)
  - [Writing Tests With frida-test](#writing-tests-with-frida-test)
- [Helper Scripts](#helper-scripts)
  - [Benchmarks](#benchmarks)

<!-- /TOC -->

## Requirements

| For                 | You need                                                                                                                                              |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| frooky itself       | Python 3.12 or later with [uv](https://docs.astral.sh/uv/), and Node.js 26 with `npm`                                                                 |
| Android target apps | A JDK, and the Android SDK and NDK, with `ANDROID_HOME` set to the SDK                                                                                |
| iOS target apps     | A Mac with Xcode. For an iPhone also [`gum-graft`](./ios.md#frida-gadget-with-gum-graft) on the `PATH`, and an Apple Development team in the Keychain |
| Agent tests         | A [device](#test-setup) with a target app, and `adb` for Android. An app with Frida Gadget also needs Appium 4, which restarts it                     |
| Integration tests   | The same, and Appium 4                                                                                                                                |

Install Appium with the driver of your platform, and start it before you run the integration tests. With the devcontainer, it is [started for you](#devcontainer-recommended):

```bash
npm install -g appium@4
appium driver install "uiautomator2@^10"   # Android
appium driver install "xcuitest@^13"       # iOS, on a Mac
appium
```

## Setup

### Devcontainer (Recommended)

The [devcontainer](../.devcontainer/) has Python, Node.js, the JDK and the Android SDK and NDK, and builds the agent when it is created. It needs Docker, and the extension [Dev Containers](https://marketplace.visualstudio.com/items?itemName=ms-vscode-remote.remote-containers) in VS Code. Open the repository in VS Code, and choose **Reopen in Container**.

`adb` and Appium run on your computer, as the devices are connected there. Install them on it, and also `socat` on Linux. VS Code starts them with `.devcontainer/host-services.sh start`, which warns about what is missing. `status`, `stop` and `restart` are for use by hand.

The container reaches iOS apps only through Frida Gadget: in the Simulator at `host.docker.internal:27042`, and on an iPhone on USB at `host.docker.internal:27043`.

> [!WARNING]
> `host-services.sh` runs on your computer, not in the container, whenever VS Code opens the devcontainer. Look at the changes in `.devcontainer/` before you open the branch of someone else.
>
> On a Mac, other containers can reach adb and Appium too while it runs, and so control your devices: `host-services.sh stop` ends it. On Linux, only containers in the Docker network `frooky-devcontainer` can, which the script creates for the devcontainer. The script never stops or restricts an adb that another program started, but warns if it is open to the network.

### Local

```bash
git clone https://github.com/frooky-org/frooky && cd frooky
uv sync                                   # .venv with frooky in editable mode
uv run scripts/compile_agent.py --dev     # build the agent (runs npm ci)
uv run frooky --help
```

frooky has two parts: the **host** (`frooky/`, Python) has the command line and writes the output, and the **agent** (`frooky/agent/`, TypeScript) runs inside the app. The [overview](./under-the-hood/README.md#overview) shows how they work together, and [Source Layout](./under-the-hood/README.md#source-layout) where the code of the agent is.

Rebuild the agent after each change to it: the host loads `frooky/agent/dist/`. `npm run build:dev:android` in `frooky/agent` only builds the one for Android, see the [README of the agent](../frooky/agent/README.md).

To see what the agent does, log with `logger.debug()` and run frooky with `-vv`. Don't use `console.log()` in code that runs in a hook, as it can deadlock the app.

## Writing a Decoder

A decoder turns a value of the app into what the event shows. **Most types don't need one:** a hook file can name the fields or methods to show in [`types`](./decoders/README.md#types-decode-all-values-of-a-type), and an entry in a [registry](./under-the-hood/decoders.md#registries) does the same for everyone. Write a decoder if a value can only be read with code.

A decoder is one file in the [`decoders/` folder](./under-the-hood/decoders.md#files) of its language. This is all of [`javaByteBufferDecoder.ts`](../frooky/agent/src/android/java/decoders/javaByteBufferDecoder.ts):

```typescript
import type Java from "frida-java-bridge";
import { formatBytes } from "../../../shared/bytes";
import type { DecodeSettings } from "../../../shared/decoders/framework/decoderTypes";
import { JavaDecoder } from "./javaDecoder";

// The position and the limit say which bytes of the buffer a call uses, and `remaining` has these.
export class ByteBufferDecoder extends JavaDecoder {
  static override readonly types = ["java.nio.ByteBuffer"];

  decode(buffer: Java.Wrapper, settings: DecodeSettings) {
    const { position, limit, capacity, isDirect, isReadOnly } = this.callMethods(buffer, "position", "limit", "capacity", "isDirect", "isReadOnly");
    const [bytes, hasMore] = this.toBytes(buffer, settings);
    return { position, limit, capacity, direct: isDirect, readOnly: isReadOnly, remaining: formatBytes(bytes, settings.byteFormat, hasMore) };
  }
}
```

1. **Create the file and the class.** Both names end in `Decoder`, so that the build finds them. The class extends `JavaDecoder`, `NativeDecoder`, `ObjcDecoder` or `SwiftDecoder`.
2. **Name the types** that it decodes in `types`. Subclasses are included.
3. **Write `decode()`.** It gets the value and the settings of the hook file, and returns what the event shows. [Decoder Code](./under-the-hood/decoders.md#decoder-code) lists the helper functions, such as `callMethods()` and `toBytes()`.
4. **Test it** with a real object in `<name>Decoder.test.ts`, see [Writing Tests With frida-test](#writing-tests-with-frida-test).
5. **Measure it:** add a case to [`android.ts`, `ios.ts` or `nativeCases.ts`](../frooky/agent/scripts/benchmarks/), and run `uv run scripts/benchmark.py hooks -d <id> -k "<case>"`. The table `Decoding` shows how long the app waits for the decoder on every hooked call.
6. **Add it to an example** in `03_decoders/` of its language, see the [rules for examples](../.agents/skills/write-docs/SKILL.md#examples).

**Before you submit it,** check the [requirements](../.agents/skills/add-decoder/SKILL.md#requirements), above all that it doesn't change, block or crash the app. frooky only includes decoders for types of Android and iOS, not for those of an app or a library. [Rebuild the agent](#local), run `uv run scripts/format_and_lint.py` and `uv run pytest tests/host/unit`, and commit `decoders.generated.ts` too, which the build updates.

## Testing

| Tests             | What they cover                                                   | Where                                | Need                          |
| ----------------- | ----------------------------------------------------------------- | ------------------------------------ | ----------------------------- |
| Host unit tests   | The command line, hook files and output, the scripts and the docs | `tests/host/unit/`                   | The built agent, no device    |
| Agent tests       | Hooks and decoders, inside an app                                 | `*.test.ts` next to the code         | A device, a target app        |
| Integration tests | The host, the agent and an app together                           | `tests/host/integration/<platform>/` | A device, target apps, Appium |

```bash
uv run pytest tests/host/unit
uv run scripts/devices.py test-agent -a                          # on all devices, or -d <id>
uv run scripts/devices.py test-integration -d <id> -k <pattern>  # build the agent first
```

While you change the agent, only run the [tests next to the changed code](#writing-tests-with-frida-test), and all agent tests once at the end. The [Testing Guide](../AGENTS.md#testing-guide) says which tests other changes need.

With several devices, `test-agent` runs the tests that don't depend on the device only on the first one. `--full` runs all of them on every device.

### Test Setup

One device is enough to start, so use what you have. CI also runs the tests on Android emulators and in the iOS Simulator, but not on an iPhone. Each kind of device needs Frida in another way, and its own build of the [target apps](../tests/target-apps/README.md):

| Device                             | How Frida gets into the app                          | Build of the target apps                               |
| ---------------------------------- | ---------------------------------------------------- | ------------------------------------------------------ |
| Android emulator or device, rooted | `frida-server` on the device                         | `target_apps.py build -p android`                      |
| iOS Simulator                      | Nothing to install, if the tests run on the same Mac | `target_apps.py build -p ios`                          |
| iPhone without a jailbreak         | Frida Gadget in the app, prepared with `gum-graft`   | `target_apps.py build -p ios --sdk device --gum-graft` |

[Supported Platforms](../README.md#supported-platforms) has the versions that frooky is tested with. [frooky on Android](./android.md) and [frooky on iOS](./ios.md) explain the setups.

1. **Build the target apps** with the command of the table and `uv run scripts/` in front of it, e.g. `uv run scripts/target_apps.py build -p android`. Those for iOS need a Mac.
2. **Install them:** `uv run scripts/devices.py install`, those for iOS also on the Mac.
3. **Prepare Android devices:** `uv run scripts/devices.py prepare` gets root, sets SELinux to permissive, and installs and starts the right `frida-server`. Run it again after an emulator restarts, or when Frida can't connect to `frida-server`.
4. **Check the result:** `uv run scripts/devices.py list` shows each device and its state. On Android, `ready` only means that adb reaches the device, while `prepare` also checks that Frida does.

For iOS (see [frooky on iOS](./ios.md) if Frida can't attach):

- **Simulator from a container or another computer:** build with `--gadget`.
- **iPhone over Wi-Fi:** add `--gadget-address 0.0.0.0` to the build command, and the iPhone to `frooky-devices.yaml`, see below. [Require a token and TLS](#require-a-token-and-tls) first.
- **App with Frida Gadget closed or crashed:** `uv run scripts/devices.py restart -d <id>` starts it again. The tests do this on their own.

**Devices on another machine** get a name in `frooky-devices.yaml` in the repository root, which `-d` then takes. The file is gitignored, as it holds your addresses. Start from `frooky-devices.yaml.example`:

```yaml
iphone: { gadget: 192.0.2.10 }                            # an app with Frida Gadget, port 27042; WebDriverAgent on 8100
ios-simulator: { gadget: 192.0.2.20, simulator: true }
android-api36: { adb: 192.0.2.20, serial: emulator-5554 } # an adb server, port 5037, and Appium on 4723 of the same host
```

- **For an `adb` entry,** adb and Appium of the other machine have to listen on the network: `.devcontainer/host-services.sh restart --lan` starts them like this.
- **For a `gadget` entry,** WebDriverAgent has to run on the device instead of Appium. Install the target apps from the Mac.
- **frooky doesn't read the file:** use `ADB_SERVER_SOCKET=tcp:<ip>:5037 uv run frooky -D emulator-5554 ...` or `uv run frooky -H <ip>:27042 -n Gadget ...`.

> [!WARNING]
> adb, WebDriverAgent and Appium have no authentication, and Frida Gadget only has one if you set it up: anyone who reaches their ports controls the device. Open them only in a trusted network, and stop them when you are done.

#### Require a Token and TLS

By default, anyone in the network can connect to a Gadget with `--gadget-address 0.0.0.0`. This script creates a token and a certificate for it:

```bash
uv run scripts/generate_frida_credentials.py
```

1. **Run it once.** It writes the token, the certificate and its private key into `frooky-devices.yaml`, which is gitignored.
2. **Build and install the apps again** with `--gadget-address 0.0.0.0`. The build puts all three into the Gadget.
3. **Copy the section `frida:`** into the `frooky-devices.yaml` of your other computers. One that only runs the tests doesn't need `private-key`.

The tests and benchmarks then use both for every `gadget` entry. If `devices.py list` shows `other token or certificate in the app`, build and install the app again.

- **The token and the private key are in the file as plain text,** so only use them for test devices. To keep the token out of it, use `--print-token`, and set it as `FRIDA_TOKEN` where you build and test.
- **A built app has the token and the private key in it,** so don't pass it on. `devices.py install` removes them from the built app once it is installed. For another device, build it again, or install it with `--keep-build`. The build deletes the build folder on Android, as it has copies of them.
- **To store the files yourself,** use `-o <folder>`. `certificate` and `private-key` can also be paths.
- **For `frida`, `frida-test` and frooky,** set `FRIDA_TOKEN` and `FRIDA_CERTIFICATE`, see [Security](./security.md#remote-frida-server).
- **The local setup stays open,** so that other Frida tools can use it too: a Gadget on `127.0.0.1`, which is the default, and `frida-server` on Android, which is only reached through adb.
- **WebDriverAgent stays open:** it has no authentication, so the warning above still holds for an iPhone.

### Writing Tests With frida-test

The agent tests run with [frida-test](https://www.npmjs.com/package/frida-test) inside a target app, so `Java.use`, `Process` and `Module` work in them. It bundles the agent code itself, so you don't have to build the agent. While you write a test, run only its file or folder:

```bash
cd frooky/agent
npm run frida-test:android -- -U ./src/shared ./src/android/java/decoders   # only these files
npm run frida-test:android -- -U -g "toHex\(\)" ./src/shared                # only tests whose describe/it titles match
npm run test:android -- -U                                                  # all; test:ios:simulator on a Mac
```

- **The device** is `-U`, `-D <serial>` or `$FRIDA_DEVICE`, else `$FRIDA_HOST`, else the local one.
- **On iOS,** run only some files with `npm run frida-test:ios:simulator -- ./src/ios/objc` on a Mac. For an app with Frida Gadget, e.g. on an iPhone, use `uv run scripts/devices.py test-agent -d <id> ./src/ios/objc` in the repository root.
- **`--reporter failures`** or `FRIDA_TEST_REPORTER=failures` prints only the failed tests and the summary.
- **`-o out.json`** writes a report with the file, line and log of each test.
- **In VS Code,** the **Testing** view lists the host tests and the agent tests, except those in `src/ios`. `uv run pytest tests/agent/unit -k "toHex"` runs the agent tests in the same way in a terminal. They run on `$FRIDA_DEVICE`, else `$ANDROID_SERIAL`, else the USB device. A `describe(` or `it(` has to start its line, with its title on the same line, to be found.

Put a test next to its code, e.g. `src/shared/namePattern.test.ts`. `describe`, `it` and `expect` are globals:

```typescript
import { compileClassPattern } from "./namePattern";

describe("compileClassPattern()", () => {
  it("matches '*' against exactly one dot-separated segment", () => {
    const pattern = compileClassPattern("org.owasp.*.HttpClient");
    const names = ["org.owasp.network.HttpClient", "org.owasp.HttpClient", "org.owasp.network.extra.HttpClient"];

    expect(names.filter((name) => pattern.test(name))).toEqual(["org.owasp.network.HttpClient"]);
  });
});
```

- **Assert on the values,** so a failure shows them: `expect(name).toMatch(/^ACTION_/)`, `toHaveLength()`, `toContain()`, `toBeInstanceOf()` or `toEqual()`, not `expect(...).toBe(true)`. `toEqual()` compares `NativePointer`, `Int64` and `ArrayBuffer` by value; Java and Objective-C wrappers only when they are the same object, so compare their contents: `expect(a.toString()).toBe(b.toString())`.
- **Call Java directly,** e.g. `Java.use()`, without `Java.perform()`: the tests only start once the app can run Java code. Your own threads still need it.
- **Wait for callbacks.** An error in a hook, a timer or a `NativeCallback` fails the test that is running at that time, with the message `Uncaught in a callback: ...`. If your test has already ended, this is the next one. A callback that never runs fails nothing, so check that it ran.
- **Give a slow test its own timeout** as the last argument of `it()`: the default is 5 seconds, also for a test that blocks the thread. `FRIDA_TEST_TIMEOUT_FACTOR=4` multiplies all timeouts on a slow machine.
- **Every file and `describe()` needs a test,** or the run fails. Skip what a target can't run, e.g. with `describe.skip()`.
- **Stay independent of the target app** in Android and shared tests: use Android and Java classes, `libc` or an inline `CModule`, not the app's `MastgTest` methods. A test that needs a method of a target app is an integration test. Only the tests in `src/ios` can use the Objective-C and Swift types of the target app.
- **One test file per source file, complete by itself:** `nativeHookManager.test.ts` tests `nativeHookManager.ts`, with a `describe()` per topic. It has its own helper functions and test data, and imports only the code it tests, never another test file or a file with helpers. A few repeated lines are better than a helper that a reader has to look up elsewhere.
- **Shared tests run on both platforms:** take the module of a C function from its address, `Process.getModuleByAddress(Module.getGlobalExportByName("atoi"))`, instead of naming `libc.so`, which is e.g. `libsystem_c.dylib` on iOS.
- **One platform only:** `CURRENT_PLATFORM === "android" ? it : it.skip` registers a test on one platform, e.g. for bionic or ELF sections, and reports it as skipped on the other. Name it `itOnAndroid` or `itOnIos`: the **Testing** view of VS Code only finds these names.
- **Compiled C code:** skip a test with an inline `CModule` where none can be compiled, i.e. if `cModuleUnavailableReason()` has a text. The names for VS Code are `itWithCModule` and `describeWithCModule`.
- **Detach fast:** give a `JavaHookManager` 100 ms as its third argument, so that `prepareDetach()` takes 0.1 s instead of 1 s.

## Helper Scripts

Run them with `uv run scripts/<name>`. `--help` shows all options. `-d <id>` selects a device (`devices.py list` shows the ids), and `-a` all of them. `devices.py install` and `delete` have no `-a`, as they take all devices without `-d`.

| Script                          | What it does                                                                                                                                                                   | Example                                              |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| `compile_agent.py`              | Builds the agents for Android and iOS into `frooky/agent/dist/`                                                                                                                | `--dev`                                              |
| `format_and_lint.py`            | Runs the static checks (lint, formatting, types, docs) at the same time. `-l` lists them                                                                                       | `prettier docs`                                      |
| `target_apps.py`                | Builds the target apps into `tests/target-apps/<platform>/dist/`, cached. `-c` builds from scratch                                                                             | `build -p ios --sdk device --gum-graft`              |
| `devices.py`                    | Lists and prepares devices, installs, deletes and restarts target apps, runs agent and integration tests                                                                       | `test-integration -d emulator-5554 -k early_hooking` |
| `benchmark.py`                  | Measures how fast and stable frooky is, see [Benchmarks](#benchmarks)                                                                                                          | `hooks -d emulator-5554 -k callerFilter`             |
| `record_examples.py`            | Records the examples and checks their `# Expected` comments                                                                                                                    | `-d emulator-5554 -k 03_decoders`                    |
| `generate_frida_credentials.py` | Creates the token and the certificate for Frida Gadget, see [Require a Token and TLS](#require-a-token-and-tls)                                                                | `--print-token`                                      |
| `generate_*_sdk_tables.py`      | Generates the tables of the functions, types and constants that frooky knows, from the Android NDK and the iOS SDK, see [its notes](../scripts/AGENTS.md#generated-sdk-tables) | `--check`                                            |

### Benchmarks

Run a benchmark before and after a change to the code it measures, with nothing else running on the machine or the device. Compare only the times of one device.

| Command                      | Measures                                                                                                                            | Run it after a change to                           |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `benchmark.py hooks`         | Median time per hooked call, and of the first call on a new thread, per kind of hook and setting                                    | Code that runs on every hooked call                |
| `benchmark.py install`       | Time until all hooks are installed, in a new app each time, and the longest time another thread waits for the JavaScript lock       | How hooks are searched or installed                |
| `benchmark.py load`          | Events and MB per second in the output file, and dropped events, when the app calls hooks non-stop                                  | The event queue, the events' text, the output file |
| `benchmark.py load --stress` | Whether the app survives, no event is lost and no thread waits longer than 2 seconds, while hooks are removed, installed and called | How hooks are installed, removed or called         |
| `benchmark.py stress`        | Whether an Android app starts 20 times with many hooks, with and without `installEarly`                                             | Spawning or early hooking                          |

`-k <text>` runs only some cases of `hooks`, `install` and `load`, and `-n <starts>` sets the number of starts of `stress`. The two stress runs print what passed and what failed, the others Markdown tables. `-o <file>` writes every measurement as JSON, for `stress` how many starts passed. After a change to native hooks, also run `load --stress` with `--runtime v8`.

This command measures all devices, and writes the numbers into [Performance](./performance.md) and the table of [Best Practices](./best-practices.md#keep-the-app-fast-and-stable). Run it again to go on after an interruption:

```bash
uv run scripts/benchmark.py tables --measure results
```
