# Development

How to build, extend and test frooky, and what to check before a release.

| You want to                                            | Start with                                                                                                                                                                                 |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Build frooky                                           | [Requirements](#requirements) and [Setup](#setup)                                                                                                                                          |
| Understand the code                                    | [Source Layout](./under-the-hood/README.md#source-layout), [Life of a Hook](./under-the-hood/README.md#life-of-a-hook) and [Capture an Event](./under-the-hood/events.md#capture-an-event) |
| Show the values of a type in another way               | [Writing a Decoder](#writing-a-decoder)                                                                                                                                                    |
| Add a C function, struct or constant that frooky knows | The [lists](../scripts/native_functions/README.md), from which the tables are generated                                                                                                    |
| Change the hook-file format, e.g. add a setting        | [Change the hook-file format](../.agents/skills/change-hook-schema/SKILL.md)                                                                                                               |
| Add an example, or a method to a target app            | The [rules for examples](../.agents/skills/write-docs/SKILL.md#examples) and [target apps](../.agents/skills/target-apps/SKILL.md#add-a-test-situation)                                    |
| Test a change                                          | [Testing](#testing)                                                                                                                                                                        |
| Open a pull request                                    | [CI](#ci)                                                                                                                                                                                  |

[AGENTS.md](../AGENTS.md) has the rules for every change. Its [skills](../AGENTS.md#skills), to which some of these links lead, are written for coding agents, but describe the steps for people too.

<!-- TOC -->

- [Requirements](#requirements)
- [Setup](#setup)
  - [Local](#local)
  - [Devcontainer](#devcontainer)
- [Writing a Decoder](#writing-a-decoder)
  - [Before You Submit a Decoder](#before-you-submit-a-decoder)
  - [Example: `ByteBuffer`](#example-bytebuffer)
  - [Helper Functions](#helper-functions)
  - [Access the Settings](#access-the-settings)
  - [If a Value Can't Be Decoded](#if-a-value-cant-be-decoded)
  - [A Decoder for All Languages](#a-decoder-for-all-languages)
- [Testing](#testing)
  - [Test Setup](#test-setup)
  - [Writing Tests With frida-test](#writing-tests-with-frida-test)
- [Helper Scripts](#helper-scripts)
  - [Benchmarks](#benchmarks)
- [CI](#ci)
- [Releases](#releases)
  - [Before a Release](#before-a-release)

<!-- /TOC -->

## Requirements

You need Linux or macOS. Only the host unit tests also run on Windows.

| For                 | You need                                                                                                                                              |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| frooky itself       | Python 3.12 or later with [uv](https://docs.astral.sh/uv/), and Node.js 26 with `npm`                                                                 |
| Android target apps | A JDK, and the Android SDK and NDK, with `ANDROID_HOME` set to the SDK                                                                                |
| iOS target apps     | A Mac with Xcode. For an iPhone also [`gum-graft`](./ios.md#frida-gadget-with-gum-graft) on the `PATH`, and an Apple Development team in the Keychain |
| Agent tests         | A [device](#test-setup) with a target app, and `adb` for Android. An app with Frida Gadget also needs Appium 4, which restarts it                     |
| Integration tests   | The same, and Appium 4                                                                                                                                |

Install Appium with the driver of your platform, and start it before you run the integration tests. With the devcontainer, it is [started for you](#devcontainer):

```bash
npm install -g appium@4
appium driver install "uiautomator2@^10"         # Android
appium driver install "xcuitest@^13"             # iOS, on a Mac
appium --allow-insecure=uiautomator2:adb_shell   # the option is only needed for Android
```

## Setup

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

### Devcontainer

The [devcontainer](../.devcontainer/) has Python, Node.js, the JDK and the Android SDK and NDK, and builds the agent when it is created. It needs Docker, and the extension [Dev Containers](https://marketplace.visualstudio.com/items?itemName=ms-vscode-remote.remote-containers) in VS Code. Open the repository in VS Code, and choose **Reopen in Container**.

`adb` and Appium run on your computer, as the devices are connected there. Install them on it, and also `socat` on Linux. VS Code starts them with `.devcontainer/host-services.sh start`, which warns about what is missing. `status`, `stop` and `restart` are for use by hand.

The container reaches iOS apps only through Frida Gadget: in the Simulator at `host.docker.internal:27042`, and on an iPhone on USB at `host.docker.internal:27043`.

> [!WARNING]
> `host-services.sh` runs on your computer, not in the container, whenever VS Code opens the devcontainer. Look at the changes in `.devcontainer/` before you open the branch of someone else. On Linux, other containers of your computer can reach adb and Appium too while it runs, and so control your devices: `host-services.sh stop` ends it.

## Writing a Decoder

A decoder turns a value of the app into what the event shows. **Often you don't have to write one:** in the YAML hook file, [`types`](./decoders/README.md#types-decode-all-values-of-a-type) says which fields or methods of a class or a struct an event shows. If a type of the platform should always be shown in this way, add an entry to the [registry](./under-the-hood/decoders.md#registries) of its language.

Write a decoder for a value that its fields or methods can't describe:

| The value                                | Example                                                                    |
| ---------------------------------------- | -------------------------------------------------------------------------- |
| Changes when it is read in the usual way | A `ByteBuffer`: `get()` moves its position                                 |
| Has a layout that depends on its data    | A `struct sockaddr`: an IPv4 or IPv6 address, or the path of a Unix socket |
| Only refers to the data                  | A file descriptor: the system knows which file or socket it is             |
| Has to be parsed from its bytes          | A certificate on iOS                                                       |

### Before You Submit a Decoder

- **Read the [requirements](../.agents/skills/add-decoder/SKILL.md#requirements):** a decoder runs in the app, on its threads, so it must not change, block or crash the app.
- **Only add decoders for types of the platform.** Keep one for a type of an app in your own build.
- **Test it** with a real object, in `<name>Decoder.test.ts` next to it, see [Writing Tests With frida-test](#writing-tests-with-frida-test). Check the exact output, also with a small `maxLength` and `maxItems`, and that the object is the same as before.
- **Document it** in an example: a file in `03_decoders/` of its language gets a hook that records such a value, see the [rules for examples](../.agents/skills/write-docs/SKILL.md#examples). The pages of the languages only show a few types, e.g. in [Known Types](./decoders/java.md#known-types), so most decoders need no new row there.
- **Run the checks** [for every pull request](#ci). Also commit `decoders.generated.ts`: the build writes the list of the decoders into it.

More decoders to read: [`nativeSockaddrDecoder.ts`](../frooky/agent/src/shared/native/decoders/nativeSockaddrDecoder.ts) (a struct of C), [`javaCursorDecoder.ts`](../frooky/agent/src/android/java/decoders/javaCursorDecoder.ts) (calls methods with arguments) and [`objcCertificateDecoder.ts`](../frooky/agent/src/ios/objc/decoders/objcCertificateDecoder.ts) (needs all bytes).

### Example: `ByteBuffer`

A decoder is one file, with the types that it is for and the function that decodes them. The build finds it. [The Architecture](./under-the-hood/decoders.md#the-architecture) shows how the parts work together.

The position and the limit of a `java.nio.ByteBuffer` say which of its bytes a call uses. Its decoder shows both and these bytes, without moving the position. This is all of [`javaByteBufferDecoder.ts`](../frooky/agent/src/android/java/decoders/javaByteBufferDecoder.ts):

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

An event then has:

```json
{
  "type": "java.nio.HeapByteBuffer",
  "value": {
    "position": 2,
    "limit": 6,
    "capacity": 6,
    "direct": false,
    "readOnly": false,
    "remaining": "ooky"
  }
}
```

- **The names of the file and of the class** end in `Decoder`, as the build finds them by that.
- **`types`** are what frooky compares with the declared type of a value or the class of an object. The decoder is also used for subclasses, here `HeapByteBuffer`, and for nested values, e.g. in a list of buffers.
- **`decode()`** gets the value as Frida gives it, here a `Java.Wrapper`, and the [settings](#access-the-settings) of the hook file. It returns only the value, as frooky adds the type.
- **`callMethods()` and `toBytes()`** are [helper functions](#helper-functions). `toBytes()` stops at `maxLength`, and `hasMore` says whether there are more bytes, so that `formatBytes()` adds `...`.

[Rebuild the agent](#local) and run `uv run frooky` to use a new decoder.

**The other languages** work in the same way: extend `NativeDecoder`, `ObjcDecoder` or `SwiftDecoder`, and put the file into the [`decoders/` folder](./under-the-hood/decoders.md#files) of the language. One for C goes into `shared/native/decoders/`, or into `android/native/decoders/` or `ios/native/decoders/` if only one platform has the type.

In `types`, a type of C has no `const` and no `*`, e.g. `struct session` for a `const struct session *`. A class of Objective-C has its name, and a type of Swift also its module, e.g. `Foundation.URLRequest`.

In Objective-C and Swift, also list in `calls` which methods the decoder calls on the object, as in [`objcTextInputDecoder.ts`](../frooky/agent/src/ios/objc/decoders/objcTextInputDecoder.ts). If the app has replaced one of them, e.g. in a subclass, frooky doesn't use the decoder for this object.

### Helper Functions

The decoder has access to the following helper functions of [`BaseDecoder`](../frooky/agent/src/shared/decoders/baseDecoder.ts):

| Function                          | What it gives                                                                                                           |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `decodeAs("char *", value)`       | The value as frooky decodes this type. The third argument has the length of a buffer: `{ length: 16 }`                  |
| `decodeInner(value)`              | An element, a field or an object as frooky decodes it                                                                   |
| `toText(value, settings)`         | `[text, hasMore]`: a text, or what `toString()` or `-description` returns, up to `maxLength`                            |
| `toBytes(value, settings)`        | `[bytes, hasMore]`: a `Uint8Array`, up to `maxLength`. A pointer of C needs a length, see [below](#access-the-settings) |
| `toNumber(value)`                 | A number, or a text for an integer beyond 2^53                                                                          |
| `toFields(value, "name", "size")` | An object with these fields, or with all fields if you name none                                                        |
| `callMethods(value, "getName")`   | An object with what these methods without arguments return. It runs them, so only call one that changes nothing         |
| `toList(value, settings, visit)`  | Calls `visit(element)` for each element, up to `maxItems`. Returns whether there are more                               |
| `toMap(value, settings, visit)`   | The same with `visit(key, element)`                                                                                     |

**Show what methods return,** as in [`objcTextInputDecoder.ts`](../frooky/agent/src/ios/objc/decoders/objcTextInputDecoder.ts):

```typescript
return this.callMethods(textField, "text", "placeholder", "accessibilityIdentifier", "isSecureTextEntry");
```

**Decode a value whose type you know,** as in [`javaCursorDecoder.ts`](../frooky/agent/src/android/java/decoders/javaCursorDecoder.ts), which reads the SQL text from a field:

```typescript
sql: this.decodeAs("java.lang.String", sqlOf.read(query)),
```

**Go through a list:**

```typescript
const elements: unknown[] = [];
const hasMore = this.toList(value, settings, (element) => elements.push(this.decodeInner(element)));
if (hasMore) elements.push(`[truncated at ${settings.maxItems}]`);
```

- **`decode()` can return objects of the app, pointers and `Uint8Array`s,** also inside of what it returns: frooky decodes them.
- **An element can only be read while `visit` runs,** as Java frees it afterwards.
- **A text that `decode()` returns isn't cut** at `maxLength`. For a text that the decoder only passes on to the event, use `decodeAs()`, which cuts it.

### Access the Settings

The second argument of `decode()` has the [settings](./decoders/settings.md) for this value. Pass it on to the helper functions, or read what you need:

```typescript
decode(cursor: Java.Wrapper, { maxItems }: DecodeSettings) {
```

Change a setting for a single call, e.g. to read all bytes for a hash, or the 16 bytes at a pointer of C:

```typescript
const [all, hasMore] = this.toBytes(value, { ...settings, maxLength: settings.maxBytesRead });
const [iv] = this.toBytes(pointer, { ...settings, slice: { length: 16 } });
```

The constructor can reject settings that make no sense for the decoder, as in [`nativeSockaddrDecoder.ts`](../frooky/agent/src/shared/native/decoders/nativeSockaddrDecoder.ts). frooky then logs a warning and uses the next decoder:

```typescript
constructor(context: DecoderContext<any>) {
  super(context);
  if (context.settings.slice?.offset !== undefined) throw new Error("a socket address has no 'slice.offset'");
}
```

### If a Value Can't Be Decoded

| `decode()`          | Then                                                                                                                  |
| ------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Returns a value     | The event shows it                                                                                                    |
| Returns `undefined` | The [next level](./decoders/README.md#how-frooky-chooses-a-decoder) decodes the value, e.g. by its text or its fields |
| Throws              | The same, and frooky logs a warning once. Throw for a value that can't be read, instead of returning a guess          |

The name of a field or method that doesn't exist also throws, and the warning lists the ones that do.

### A Decoder for All Languages

`hex` works on a `byte[]`, a `void *`, an `NSData` and a `Data`. Such a decoder is in `shared/decoders/`, extends `BaseDecoder` and reads with `this.converter` ([`valueConverter.ts`](../frooky/agent/src/shared/decoders/framework/valueConverter.ts)), which has the same functions in every language. It has a name for hook files instead of `types`:

```typescript
import { BaseDecoder } from "./baseDecoder";
import type { DecodeSettings } from "./framework/decoderTypes";
import { allBytes } from "./framework/valueConverter";

export class Sha256Decoder extends BaseDecoder {
  static override readonly decoderName = "sha256";
  override readonly returnsEventValue = true;

  override fits(): boolean {
    return this.converter.can("bytes");
  }

  decode(value: unknown, settings: DecodeSettings): string {
    return Checksum.compute("sha256", allBytes(this.converter, value, settings).slice().buffer);
  }
}
```

- **`returnsEventValue`** says that the result is only text, numbers and lists or objects of them, so that frooky doesn't look for bytes, pointers and objects of the app in it. It saves a little time.
- **`fits()`** says whether the type has what the decoder needs. If not, frooky applies the decoder to each element of a list.
- **A name is part of the hook-file format,** so it also needs an entry in the schema, see [A Name for `decoder:`](../.agents/skills/add-decoder/SKILL.md#a-name-for-decoder).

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

One device is enough to start, so use what you have. [CI](#ci) also runs the tests on Android emulators and in the iOS Simulator, but not on an iPhone. Each kind of device needs Frida in another way, and its own build of the [target apps](../tests/target-apps/README.md):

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

For iOS:

- **Swift hooks need an ARM64 process:** an iPhone, or the Simulator on a Mac with Apple silicon.
- **If attaching to an app in the Simulator fails,** run `sudo DevToolsSecurity -enable`.
- **If the tests don't run on the Mac of the Simulator,** e.g. in a container, they need Frida Gadget too: build with `--gadget`.
- **An app with Frida Gadget** can only be reached while it runs. The tests restart it, and `uv run scripts/devices.py restart -d <id>` does it by hand.
- **To reach an iPhone over Wi-Fi,** build with `--gadget-address 0.0.0.0`, and add it to `frooky-devices.yaml`, see below. By default, the Gadget only listens on `127.0.0.1`, which is enough for USB.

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
> adb, Frida Gadget, WebDriverAgent and Appium have no authentication: anyone who reaches their ports controls the device. Open them only in a trusted network, and stop them when you are done.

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

| Script                     | What it does                                                                                                                                                                   | Example                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| `compile_agent.py`         | Builds the agents for Android and iOS into `frooky/agent/dist/`                                                                                                                | `--dev`                                              |
| `format_and_lint.py`       | Runs the static checks (lint, formatting, types, docs) at the same time. `-l` lists them                                                                                       | `prettier docs`                                      |
| `target_apps.py`           | Builds the target apps into `tests/target-apps/<platform>/dist/`, cached. `-c` builds from scratch                                                                             | `build -p ios --sdk device --gum-graft`              |
| `devices.py`               | Lists and prepares devices, installs, deletes and restarts target apps, runs agent and integration tests                                                                       | `test-integration -d emulator-5554 -k early_hooking` |
| `benchmark.py`             | Measures how fast and stable frooky is, see [Benchmarks](#benchmarks)                                                                                                          | `hooks -d emulator-5554 -k callerFilter`             |
| `record_examples.py`       | Records the examples and checks their `# Expected` comments, see [Before a Release](#before-a-release)                                                                         | `-d emulator-5554 -k 03_decoders`                    |
| `generate_*_sdk_tables.py` | Generates the tables of the functions, types and constants that frooky knows, from the Android NDK and the iOS SDK, see [its notes](../scripts/AGENTS.md#generated-sdk-tables) | `--check`                                            |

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

## CI

**Before you open a pull request,** run what CI checks without a device: `uv run scripts/format_and_lint.py` and `uv run pytest tests/host/unit`. Say in it on which devices you ran the agent tests. A commit message starts like `fix(agent): keep the memory of set values`, see [Commit messages](../.agents/skills/write-messages/SKILL.md#commit-messages). Don't change version numbers, as the version comes from the git tag of a release.

| Workflow                                  | Runs                                                                                                                                                                                   |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verify-host.yml`                         | Every push: the wheel, the host unit tests, the static checks, e.g. of the generated schemas, and the [standalone agent](../frooky/agent/README.md#standalone-build) with all examples |
| `test-android.yml`                        | Agent and integration tests at the same time, on emulators with API 35 and API 36                                                                                                      |
| `test-agent-ios.yml`, `test-host-ios.yml` | Agent and integration tests in an iOS Simulator on a macOS runner                                                                                                                      |
| `build-target-apps-*.yml`                 | The target apps, cached until their sources change. These include the `Makefile`, which names the commit of the base app                                                               |
| `publish.yml`                             | When a GitHub release is published: the Android tests and the host unit tests, then the upload to PyPI. The iOS tests aren't among them, so look at their last run first               |

- **A pull request from a fork** starts the same workflows as a push to this repository. The host unit tests then run on all systems and Python versions named below.
- **The device workflows run only when a file their tests use changes,** as listed in their `paths:`. Add a file there when a test starts to depend on it.
- **More configurations** by hand (**Actions → Run workflow**): `verify-host.yml` runs the host unit tests on Linux, macOS and Windows with Python 3.12 and 3.14, and `test-android.yml` its tests on other Android versions.
- **The iOS jobs pin** macOS 26, Xcode 26.6 and the iOS 26.5 Simulator. Change them together.
- **Security:** no secrets, actions pinned to exact versions (Dependabot updates them), and tokens that can only read, except those of `sync-labels.yml`, which adds labels, and `publish.yml`, which uploads to PyPI. Pass values to `run:` scripts through `env:`, not as `${{ }}`.

## Releases

Publishing a GitHub release starts [`publish.yml`](#ci), which uploads the package to PyPI. Its tag is e.g. `v0.13.0`, or `v0.13.0rc1` for a preview, which also needs **Set as a pre-release**. [Versions](../.agents/skills/write-messages/SKILL.md#versions) says which number comes next.

### Before a Release

Two scripts compare the working tree with the last release (the newest tag, also of a preview), or with another version from `v0.13.0b1` on. They build the earlier version in a temporary folder, and run both versions on the same device with the same app. They only report, and change nothing.

**What a hook records:** `record_examples.py` records all [examples](./examples/README.md), in 3 to 5 minutes per device. It needs the installed target apps and Appium.

```bash
uv run scripts/compile_agent.py --prod
uv run scripts/record_examples.py -a --compare          # or --compare <tag, branch or commit>
```

| Line            | Meaning                                                                                                                     |
| --------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `DOESN'T FIT`   | The `# Expected` comment doesn't fit the events, the run failed, or frooky doesn't accept the hook file. The exit code is 1 |
| `FAILED`        | The device couldn't be used. The exit code is 1                                                                             |
| `NOT CHECKED`   | The device can't record the example, e.g. as its `offset` fits another build only. Check it by hand                         |
| `CHANGED since` | The fields with other values than before: `-` before, `+` now. Each one is either intended or a bug. The exit code stays 0  |
| `NOT COMPARED`  | The field differs between two recordings of the same version, e.g. random bytes                                             |
| `NEW since`     | The earlier version doesn't have this example                                                                               |

The check only finds a text, key, value or number of a comment that no event has, not a wrong order or number of events. The comparison with the earlier version only looks at the names of `objectId`, `address` and `fd`, as their values differ in every run. The recordings are in `results/examples/<device>/<version>/`, where the working tree is the version `now`.

**How fast it is:** `benchmark.py compare` runs `hooks` and `install`, or what `--only` names, e.g. `--only load`. It takes about 45 minutes for six devices. Meanwhile, run nothing else on them or on their computers, and don't edit the Python files of the working tree.

```bash
uv run scripts/benchmark.py compare -a                                 # or with a version: compare v0.13.0b1 -a
uv run scripts/benchmark.py compare -d <id> --only hooks -k "<case>"   # again, for a case that is slower or unclear
```

- **Slower or faster** is a case whose medians of three runs per version differ by more than 7%, if the times of the two versions don't overlap. If they do, it is **unclear**: measure it again.
- **The median ratio of a device** below each table is about 1.00. If it isn't, the whole device or everything in frooky got slower or faster.
- **The exit code** is 1 if a run gave no result or nothing could be compared, but 0 if something got slower.
