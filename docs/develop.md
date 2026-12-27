# Development

How to build, test and extend frooky on Linux or macOS. The [devcontainer](../.devcontainer/) has the build and test tools; `adb` and Appium run on the host, managed by `.devcontainer/host-services.sh`. The host unit tests also run on Windows.

<!-- TOC -->

- [Setup](#setup)
- [Tested Environments](#tested-environments)
- [Tests](#tests)
  - [Agent Tests](#agent-tests)
  - [Writing Agent Tests](#writing-agent-tests)
  - [Tests in VS Code](#tests-in-vs-code)
- [Testing on iOS](#testing-on-ios)
  - [In the Simulator on the Mac](#in-the-simulator-on-the-mac)
  - [From the Devcontainer, Through Frida Gadget](#from-the-devcontainer-through-frida-gadget)
- [Writing a Decoder](#writing-a-decoder)
  - [Example: A Struct of C](#example-a-struct-of-c)
  - [The Same in Each Language](#the-same-in-each-language)
  - [What a Decoder Can Use](#what-a-decoder-can-use)
  - [Settings: Limits and `slice`](#settings-limits-and-slice)
  - [If a Value Can't Be Decoded](#if-a-value-cant-be-decoded)
  - [A Decoder for All Languages](#a-decoder-for-all-languages)
  - [Before You Open a Pull Request](#before-you-open-a-pull-request)
- [Scripts](#scripts)
  - [Remote Devices](#remote-devices)
  - [Benchmarks](#benchmarks)
  - [Before a Release](#before-a-release)
- [CI](#ci)
- [Releases](#releases)

<!-- /TOC -->

## Setup

You need Python 3.12 or later with [uv](https://docs.astral.sh/uv/), and Node.js 26 with `npm`:

```bash
git clone https://github.com/frooky-org/frooky && cd frooky
uv sync                                   # .venv with frooky in editable mode
uv run scripts/compile_agent.py --dev     # build the agent (runs npm ci)
uv run frooky --help
```

Rebuild the agent after each change to it: the host loads `frooky/agent/dist/`.

For the device tests you also need:

- **A device:** an Android emulator or device with `frida-server` (`scripts/devices.py prepare` sets it up), or an iOS app with Frida Gadget, see [Testing on iOS](#testing-on-ios).
- **Appium 4** for the integration tests, with the drivers `uiautomator2@^10` (Android, started with `--allow-insecure=uiautomator2:adb_shell`) and, on macOS, `xcuitest@^13` (iOS). `.github/scripts/*/install-appium.sh` install them.
- **With the devcontainer:** `adb` and Appium on the host, plus `socat` on Linux and `gum-graft` on macOS for iPhone builds. `host-services.sh start` runs when VS Code starts, and warns about what is missing.

> [!WARNING]
> `.devcontainer/host-services.sh` runs on your computer, not in the container, whenever VS Code opens the devcontainer. Look at the changes in `.devcontainer/` before you open the branch of someone else. On Linux, other containers of your computer can reach adb and Appium too while it runs, and so control your devices: `host-services.sh stop` ends it.

## Tested Environments

| Platform                                                   | Version                           | Frida mode                                            |
| ---------------------------------------------------------- | --------------------------------- | ----------------------------------------------------- |
| Android emulator (`google_apis`, arm64 and x86_64)         | Android 15 and 16 (API 35 and 36) | `frida-server` (rooted)                               |
| Android emulator on GitHub Actions (`google_apis`, x86_64) | Android 15 and 16 (API 35 and 36) | `frida-server` (rooted)                               |
| iOS Simulator on GitHub Actions (`macos-26`, arm64)        | iOS 26.5, Xcode 26.6              | Local (no Gadget)                                     |
| iOS Simulator (iPhone 18) on a Mac                         | iOS 27.2 and 27.3                 | Local (no Gadget), and Gadget (from the devcontainer) |
| iPhone SE (2nd generation), not jailbroken                 | iOS 27.2 and 27.3                 | Frida Gadget, grafted with `gum-graft`                |

## Tests

| Tests                       | Where                                | Needs                         | Run                                                               |
| --------------------------- | ------------------------------------ | ----------------------------- | ----------------------------------------------------------------- |
| Host unit tests             | `tests/host/unit/`                   | Nothing                       | `uv run pytest tests/host/unit`                                   |
| [Agent tests](#agent-tests) | `*.test.ts` next to the code         | A device, a target app        | `npm run test:android -- -U` in `frooky/agent`                    |
| Integration tests           | `tests/host/integration/<platform>/` | A device, target apps, Appium | `uv run scripts/devices.py test-integration -d <id> -k <pattern>` |

The integration tests and `docs/examples/` run against frooky's own [target apps](../tests/target-apps/README.md), which the [scripts](#scripts) build and install:

```bash
uv run scripts/target_apps.py build -p android      # cached, -c for a clean build, --gadget with Frida Gadget
uv run scripts/devices.py install --platform android
```

### Agent Tests

The agent tests run with [frida-test](https://www.npmjs.com/package/frida-test) inside `value_passing_java.frooky.target.app` on the device (`$FRIDA_TEST_APP`), so `Java.use`, `Process` and `Module` work in them. frida-test bundles the agent code itself, so they need no agent build:

```bash
cd frooky/agent
npm ci                                                     # once, and after package-lock.json changes
npm run test:android -- -U                                 # all, on the USB device or emulator; -D <serial> for one of several
npm run frida-test:android -- -U ./src/shared ./src/android/java/decoders   # only these files
npm run frida-test:android -- -U -g "toHex\(\)" ./src/shared            # only tests whose describe/it titles match
uv run scripts/devices.py test-agent -a                    # all devices, from the repository root; --full, see below
```

- `test:android` runs the tests of `src/android`, `src/shared` and `src/FrookyAgent.ts`. The iOS scripts run `src/ios` instead of `src/android`.
- frida-test takes the device like frida: `-U`, `-D <serial>` or `$FRIDA_DEVICE`, else `$FRIDA_HOST`, else the local device.
- `test-agent -a` on several devices runs all tests on the first one. The others run those of their platform, `src/shared/gum`, `src/shared/native` and `FrookyAgent.test.ts`, as the other shared tests don't depend on the device. `--full` runs all tests on every device.
- `-o out.json` writes a report with the file, line and log of each test. A failed comparison shows a diff.
- `--reporter failures` or `FRIDA_TEST_REPORTER=failures` prints only the failed tests and the summary, instead of one line per test. `devices.py test-agent` sets it when it runs several devices at once, unless the variable is already set.

### Writing Agent Tests

Put a test next to its code, e.g. `src/shared/namePattern.test.ts`. `describe`, `it` and `expect` are globals:

```typescript
import { compileClassPattern } from "./namePattern";

describe("compileClassPattern()", () => {
  it("matches '*' against exactly one dot-separated segment", () => {
    expect(compileClassPattern("org.owasp.*.HttpClient").test("org.owasp.network.HttpClient")).toBe(true);
  });
});
```

- **Assert on the values,** so a failure shows them: `expect(name).toMatch(/^ACTION_/)`, `toHaveLength()`, `toContain()`, `toBeInstanceOf()` or `toEqual()`, not `expect(...).toBe(true)`. `toEqual()` compares `NativePointer`, `Int64` and `ArrayBuffer` by value; Java and Objective-C wrappers only when they are the same object, so compare their contents: `expect(a.toString()).toBe(b.toString())`.
- **Stay independent of the target app:** use Android and Java classes, `libc` or an inline `CModule`, not the app's `MastgTest` methods. A test that needs a method of a target app is an integration test.
- **One test file per source file, complete by itself:** `nativeHookManager.test.ts` tests `nativeHookManager.ts`, with a `describe()` per topic. It has its own helper functions and test data, and imports only the code it tests, never another test file or a file with helpers. A few repeated lines are better than a helper that a reader has to look up elsewhere.
- **Shared tests run on both platforms:** take the module of a C function from its address, `Process.getModuleByAddress(Module.getGlobalExportByName("atoi"))`, instead of naming `libc.so`, which is e.g. `libsystem_c.dylib` on iOS.
- **One platform only:** `CURRENT_PLATFORM === "android" ? it : it.skip` registers a test on one platform, e.g. for bionic or ELF sections, and reports it as skipped on the other.
- **Compiled C code:** a test with an inline `CModule` is skipped where none can be compiled, i.e. if `cModuleUnavailableReason()` has a text.
- **Detach fast:** give a `JavaHookManager` 100 ms as its third argument, so that `prepareDetach()` takes 0.1 s instead of 1 s.

### Tests in VS Code

The **Testing** view lists the host tests and the agent tests (through the pytest plugin `tests/agent/unit/frida_test.py`), with the Python extension the devcontainer installs. The same works on the command line:

```bash
uv run pytest tests/agent/unit -k "toHex"
```

The agent tests run on `$FRIDA_DEVICE`, else `$ANDROID_SERIAL`, else the USB device. A `describe(` or `it(` has to start its line, with its title on the same line, to be found.

## Testing on iOS

Building the iOS target apps needs a Mac with Xcode. Swift hooks need an arm64 process: a Simulator on Apple silicon or an iPhone.

### In the Simulator on the Mac

Simulator apps are processes of the Mac, so frooky reaches them without `-U`, frida-server or Gadget. Attaching may need `sudo DevToolsSecurity -enable`.

```bash
xcrun simctl boot "iPhone 18"                    # if no Simulator runs
uv run scripts/target_apps.py build -p ios       # value-passing, value-passing-release (stripped), self-terminating
uv run scripts/devices.py install --platform ios
(cd frooky/agent && npm run test:ios:simulator)
uv run pytest tests/host/integration/ios
```

An app's `app.mk` sets its build configuration and `GADGET_ON_LOAD`. Every app embeds `MastgSDK.framework`, built from `tests/target-apps/ios/MastgSDK`.

### From the Devcontainer, Through Frida Gadget

The devcontainer can't reach Simulator processes or USB devices directly. Build the apps on the Mac with Frida Gadget, and connect to it:

```bash
uv run scripts/target_apps.py build -p ios --gadget                            # Simulator
uv run scripts/target_apps.py build -p ios --sdk device --gum-graft            # iPhone; --gadget-address 0.0.0.0 for Wi-Fi
uv run scripts/devices.py install --platform ios
```

| Target    | Address from the devcontainer                                                                     |
| --------- | ------------------------------------------------------------------------------------------------- |
| Simulator | `host.docker.internal:27042`                                                                      |
| iPhone    | `host.docker.internal:27043` over USB (relayed by `host-services.sh`), or `<ip>:27042` over Wi-Fi |

- **The Gadget listens on `127.0.0.1`** by default. Build with `--gadget-address 0.0.0.0` only for Wi-Fi.
- **An iPhone build** needs `gum-graft` on `PATH` and an Apple Development team, which is read from the Keychain. Why `gum-graft` is needed: [frooky on iOS](./ios.md#why-an-iphone-without-a-jailbreak-is-different).
- **The Gadget port closes when the app stops.** `devices.py test-agent` and `test-integration` restart the app through Appium and wait for the port. Before a manual run: `uv run scripts/devices.py restart -d ios-simulator`.
- **WebDriverAgent:** the first Appium session builds it, which can outlast the driver's timeout. `WDA_DERIVED_DATA_PATH=<dir>` uses one built beforehand, as CI does with `.github/scripts/ios/build-webdriveragent.sh`.
- **[The Swift ABI probe](./swift-abi/README.md#the-swift-abi-probe)** (`npm run probe:ios -- -H host.docker.internal:27042 -n Gadget`) checks the rules of [Swift Calling Convention](./swift-abi.md). It isn't a test.

## Writing a Decoder

A decoder turns a value of the app into what the event shows. Most types need no code:

| You want to show                                         | What to do                                                                                                                                             |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A class or a struct of one app, by its fields or methods | Nothing in frooky: [`types`](./decoders/README.md#types-decode-all-values-of-a-type) in the hook file                                                  |
| A class of the platform by some of its fields or getters | An entry in the [registry](./under-the-hood/decoders.md#registries) of its language, e.g. `"java.net.URLConnection": { decoder: { fields: ["url"] } }` |
| What has to be computed or needs code to be read         | A decoder, as described here                                                                                                                           |

**A new decoder is one file.** It has the types that it is for and the function that decodes them, and the build finds it. [The Architecture](./under-the-hood/decoders.md#the-architecture) shows how the parts work together.

### Example: A Struct of C

A library has this struct. `types` in a hook file could show its fields, but not that the token has a JSON header, or that `expires` is a date:

```c
struct session {
    const char *user;
    const char *token;          /* {"alg":"HS256"}.<payload>.<signature> */
    const uint8_t *key;
    size_t key_length;
    int64_t expires;            /* seconds since 1970 */
    void (*on_close)(void);
    struct point *position;
};
```

The decoder is `frooky/agent/src/shared/native/decoders/nativeSessionDecoder.ts`. The file and the exported class both end in `Decoder`, as the build finds them by that:

```typescript
import type { DecodeSettings } from "../../decoders/framework/decoderTypes";
import { NativeDecoder } from "./nativeDecoder";

export class SessionDecoder extends NativeDecoder {
  static override readonly types = ["struct session"];

  decode(session: NativePointer, settings: DecodeSettings) {
    const [token] = this.toText(session.add(8).readPointer(), settings);
    const keyLength = session.add(24).readU64().toNumber();
    return {
      user: this.decodeAs("char *", session.readPointer()),
      algorithm: JSON.parse(token.split(".")[0]).alg,
      key: this.decodeAs("void *", session.add(16).readPointer(), { length: keyLength }),
      expires: new Date(session.add(32).readS64().toNumber() * 1000).toISOString(),
      onClose: session.add(40).readPointer(),
      position: this.decodeAs("struct point *", session.add(48).readPointer()),
    };
  }
}
```

The hook file knows the inner struct:

```yaml
types:
  struct point: "struct point { int x; int y; };"
```

For a parameter `const struct session *`, the event has:

```json
{
  "type": "const struct session *",
  "value": {
    "user": "alice",
    "algorithm": "HS256",
    "key": "0x00ff",
    "expires": "2026-12-27T07:00:00.000Z",
    "onClose": "0x1234",
    "position": { "x": 1, "y": 2 }
  }
}
```

- **`types`** are what frooky compares with the declared type of a value, here of a pointer to the struct, or with the class of an object. The decoder is also used for nested values, e.g. for a list of sessions, and for subclasses.
- **`decode()`** gets the value as Frida gives it, here a `NativePointer`. It returns only the value, as frooky adds the type.
- **`this.decodeAs()`** decodes a value like everywhere else in frooky: with the limits of the hook file, `NULL` as `null`, and `...` if it is cut.
- **`this.toText()`** reads a text to work with. A string that `decode()` returns isn't cut, so use `decodeAs()` for what the event only shows.

[Rebuild the agent](#setup) and run `uv run frooky` to use it. frooky itself only includes decoders for types of the platform, so keep one for a type of an app in your own build.

### The Same in Each Language

Extend the class of the language, and put the file into its `decoders/` folder. Only decoders are directly in there: `framework/` below it chooses a decoder and reads values, and `helpers/` has functions that a decoder can use. The name of the file ends in `Decoder.ts`:

| Language    | Class           | `decode()` gets                                                                                     | `types`                                                                       | Folder in `frooky/agent/src/`                                               |
| ----------- | --------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Java        | `JavaDecoder`   | A `Java.Wrapper`: read a field with `object.name.value`                                             | The class with its package, a nested one with a dot: `com.example.Api.Client` | `android/java/decoders/`                                                    |
| C, C++      | `NativeDecoder` | A `NativePointer`, also for a number: read that one with `this.toNumber()`                          | Without `*` and `const`: `struct session`, or a name such as `mode_t`         | `shared/native/decoders/`, or the one in `android/native/` or `ios/native/` |
| Objective-C | `ObjcDecoder`   | An `ObjC.Object`: call a method with `object.name()`                                                | The class: `NSURLRequest`                                                     | `ios/objc/decoders/`                                                        |
| Swift       | `SwiftDecoder`  | A value of TypeScript, a pointer or an object of the bridge: read its fields with `this.toFields()` | With the module, without generic arguments: `Foundation.URLRequest`           | `ios/swift/decoders/`                                                       |

In Java, with a class that has the same fields:

```typescript
export class SessionDecoder extends JavaDecoder {
  static override readonly types = ["com.example.Session"];

  decode(session: Java.Wrapper) {
    const [header, payload] = String(session.token.value).split(".");
    return {
      user: this.decodeAs("java.lang.String", session.user.value),
      algorithm: JSON.parse(header).alg,
      claims: JSON.parse(payload),
      expires: new Date(Number(session.expiresAt.value)).toISOString(),
      device: session.device.value,
    };
  }
}
```

`session.device.value` is an object. A decoder can return it as it is, and frooky decodes it by its class.

In Objective-C:

```typescript
export class RequestDecoder extends ObjcDecoder {
  static override readonly types = ["NSURLRequest"];
  static override readonly calls = ["URL", "HTTPBody", "timeoutInterval", "HTTPMethod"];

  decode(request: ObjC.Object, settings: DecodeSettings) {
    const { URL, HTTPBody, timeoutInterval } = this.callMethods(request, "URL", "HTTPBody", "timeoutInterval");
    const [method] = this.toText(request.HTTPMethod(), settings);
    return { method: method.toLowerCase(), url: URL, body: HTTPBody, timeout: timeoutInterval };
  }
}
```

**`calls`** names the methods that the decoder calls on the object, in Objective-C and Swift. If an app has replaced one of them in a subclass, frooky doesn't use the decoder for it, as its own decoders run no code of the app.

### What a Decoder Can Use

It can read the value with Frida alone. These functions of [`BaseDecoder`](../frooky/agent/src/shared/decoders/baseDecoder.ts) do the parts that are easy to get wrong:

| Function                           | What it gives                                                                                                   |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `decodeAs("char *", value)`        | The value as frooky decodes this type. The third argument has the length of a buffer: `{ length: 16 }`          |
| `toText(value, settings)`          | `[text, hasMore]`: a text, or what `toString()` or `-description` returns, up to `settings.maxLength`           |
| `toBytes(value, settings)`         | `[bytes, hasMore]`: a `Uint8Array`, up to `settings.maxLength`                                                  |
| `toNumber(value)`                  | A number, or a text for an integer beyond 2^53                                                                  |
| `toFields(value, "user", "token")` | An object with these fields, or with all without names                                                          |
| `callMethods(value, "getName")`    | An object with what these methods without arguments return. It runs them, so only call one that changes nothing |
| `toList(value, settings, visit)`   | Calls `visit(element)` for each element, up to `settings.maxItems`. Returns whether there are more              |
| `toMap(value, settings, visit)`    | The same with `visit(key, element)`                                                                             |
| `decodeInner(value)`               | An element, a field or an object as frooky decodes it                                                           |

- **A field or an element** is a number, a boolean, `null`, or a value that is still in the app. Return it, and frooky decodes it by its type, or read it with one of these functions. An element can only be read while `visit` runs, as Java frees it afterwards.
- **In C, a pointer says nothing about its type.** `toText()` reads it as a `char *`, and `toBytes()` as a buffer, whose length it needs: `this.toBytes(pointer, { ...settings, slice: { length: 16 } })`.
- **What `decode()` returns** can have objects of the app, pointers and `Uint8Array`s in it. frooky decodes the objects, and writes bytes as text or hex, as `byteFormat` says.

### Settings: Limits and `slice`

The second argument of `decode()` has the [settings](./decoders/settings.md) of the hook file for this value. The decoder is responsible for them:

- **Say if something is cut.** `toText()` and `toBytes()` stop at `maxLength` and return whether there is more. `decodeAs()` and `decodeInner()` write the `...` themselves.
- **To read all of it,** e.g. for a hash, raise the limit to `maxBytesRead`, and throw if that isn't enough:

  ```typescript
  const [bytes, hasMore] = this.toBytes(value, { ...settings, maxLength: settings.maxBytesRead });
  if (hasMore) throw new Error("it is too large for a hash");
  ```

- **A list that you build** ends at `maxItems` with `[truncated at 100]`.
- **`maxDepth`** is applied by frooky to what the decoder returns.
- **[`slice`](./decoders/settings.md#slice-decode-only-the-part-with-the-data)** has the numbers of this call, e.g. `settings.slice.length`, also if the hook file names a parameter. The functions above apply it to the value itself and its text, bytes or elements. For another pointer, pass `{ ...settings, slice: undefined }` or its own length.

**Check in the constructor what the hook file says,** as it runs once per type: when the hook is installed or, for an object, with the first one of its class. If it throws, frooky logs a warning and uses the next decoder. This is the one for a `struct sockaddr *`:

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

A name that doesn't exist also throws, and the warning lists the ones that do: `com.example.Session has no field 'title', only device, expiresAt, token, user`.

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

### Before You Open a Pull Request

- **Read the [requirements](../.agents/skills/add-decoder/SKILL.md#requirements):** a decoder runs in the app, on its threads, so it must not change, block or crash the app.
- **Test it** with a real object in `<name>Decoder.test.ts` next to it, see [Writing Agent Tests](#writing-agent-tests): the exact output, a small `maxLength` and `maxItems`, and that the object is the same as before.
- **Document it** on the page of its language, e.g. in [Known Types](./decoders/java.md#known-types).

Real examples are [`javaByteBufferDecoder.ts`](../frooky/agent/src/android/java/decoders/javaByteBufferDecoder.ts) (short), [`javaCursorDecoder.ts`](../frooky/agent/src/android/java/decoders/javaCursorDecoder.ts) (calls methods with arguments) and [`objcCertificateDecoder.ts`](../frooky/agent/src/ios/objc/decoders/objcCertificateDecoder.ts) (needs all bytes).

## Scripts

All in `scripts/`, run with `uv run scripts/<name>`. `--help` shows all options. `-d <id>` selects a device (`devices.py list` shows the ids), `-a` all of them. `devices.py install` and `delete` have no `-a`, as they take all devices without `-d`.

| Script                     | What it does                                                                                                                                                                                                        | Example                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `format_and_lint.py`       | Runs the static checks (lint, formatting, types, docs) at the same time, with one line per check. `-l` lists them                                                                                                   | `prettier docs`                                      |
| `target_apps.py`           | Builds the target apps into `tests/target-apps/<platform>/dist/`, cached. Also runs on macOS without `.venv`                                                                                                        | `build -p ios --sdk device --gum-graft`              |
| `devices.py`               | Lists devices, prepares Android devices (root, SELinux permissive, and the matching `frida-server`, checked against GitHub's SHA-256), installs, deletes and restarts target apps, runs agent and integration tests | `test-integration -d emulator-5554 -k early_hooking` |
| `benchmark.py`             | Measures the time of hooks, their installation, the startup and the throughput, checks the stability, and writes the performance pages, see [Benchmarks](#benchmarks)                                               | `hooks -d emulator-5554 -k callerFilter`             |
| `record_examples.py`       | Records all examples on devices, checks their `# Expected` comments, and compares the events with an earlier version, see [Before a Release](#before-a-release)                                                     | `-a --compare`                                       |
| `generate_*_sdk_tables.py` | Tables of the Android NDK and the iOS SDK, see [its notes](../scripts/AGENTS.md#generated-sdk-tables)                                                                                                               | `--check`                                            |

Run `prepare` again after an emulator restarts, as `frida-server` doesn't survive it, and when frida reports `unable to connect to remote frida-server`.

### Remote Devices

Devices that `devices.py` can't discover, e.g. on another machine, get a name in `frooky-devices.yaml` in the repository root. It is gitignored, as it holds your addresses. Start from `frooky-devices.yaml.example`:

```yaml
iphone: { gadget: 192.0.2.10 }                       # an app with Frida Gadget, port 27042; WebDriverAgent on 8100
ios-simulator: { gadget: 192.0.2.20, simulator: true }
android-api36: { adb: 192.0.2.20, serial: emulator-5554 } # an adb server, port 5037, and Appium on 4723 of the same host
```

- **The name is what `-d` takes,** and `-a`, `prepare`, `install` and `delete` include the entries. `list` shows whether they are reachable.
- **A `gadget` entry needs no Appium:** `devices.py` talks to WebDriverAgent itself. `ready (app closed)` is normal; `offline (no WebDriverAgent)` means it has to be started on the device. iOS apps can't be installed through it.
- **frooky doesn't read the file:** `ADB_SERVER_SOCKET=tcp:<ip>:5037 uv run frooky -D emulator-5554 ...` or `uv run frooky -H <ip>:27042 -n Gadget ...`.
- **On the remote machine,** `.devcontainer/host-services.sh restart --lan` opens adb and Appium to the network. An iPhone app needs `--gadget-address 0.0.0.0`.

> [!WARNING]
> adb, Frida Gadget, WebDriverAgent and Appium have no authentication: anyone who reaches their ports controls the device. Open them only in a trusted network, and stop them when you are done.

### Benchmarks

Run a benchmark before and after a change to the code it measures, with nothing else running on the machine or the device. `benchmark.py compare` does both, see [Before a Release](#before-a-release). Compare only the times of one device.

| Command                      | Measures                                                                                              | Run it after a change to                           |
| ---------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `benchmark.py hooks`         | Median time per hooked call, and of the first call on a new thread, per hook kind and setting         | Code that runs on every hooked call                |
| `benchmark.py install`       | Time until all hooks are installed, and the longest time another thread waits for the JavaScript lock | How hooks are searched or installed                |
| `benchmark.py startup`       | Time until the hooks are ready and until an Android app shows its first screen, and the app's memory  | How the agent loads and starts                     |
| `benchmark.py load`          | Events and MB per second in the output file, and dropped events, when the app calls hooks non-stop    | The event queue, the events' text, the output file |
| `benchmark.py load --stress` | Only whether the app survives and no event is lost, see below                                         | How hooks are installed, removed or called         |
| `benchmark.py stress`        | Starts an Android app 20 times with many hooks, with and without `installEarly`                       | Spawning or early hooking                          |

All take `-d <id>` or `-a`. `hooks`, `install`, `load` and `compare` also take `-k <text>` for some cases, and `startup` and `stress` take `-n <starts>`.

Each prints Markdown tables, and `-o <file>` writes every measurement as JSON. Show results in the style of the `write-messages` skill.

To update [Performance](./performance.md) and [Additional Performance Measurements](./under-the-hood/performance.md), one command runs the cases of these pages on all devices, one device per machine at a time. Whenever a device is done, it writes its numbers into the pages:

```bash
uv run scripts/benchmark.py tables --measure results
```

- **What it writes:** the numbers in the tables, the charts, the number of runs below them, the numbers in the text, the versions, and the systems of the devices. A sentence that needs all devices comes last.
- **What it keeps:** everything else, also the numbers of a device that wasn't measured. A failed case shows `…`.
- **The page comes first:** to add, rename or remove a row, change the page, then `scripts/benchmark_lib/_performance_rows.py`, and `scripts/benchmark_lib/_performance_sentences.py` for a sentence with numbers. If the two don't fit together, the script says so and leaves the page as it is.
- **To check by hand:** text that explains or compares numbers, and the devices and machines in the test environment.
- **The folder** gets one JSON file per benchmark. A file that exists isn't measured again, so the same command goes on after an interruption. Use a new folder for new measurements.
- **Only some benchmarks:** `--only hooks install` measures these again.
- **Only some devices:** run the single benchmark with `-d <id>` and `-o <file>`, for the cases of the page with `--documented`, and pass the files: `benchmark.py tables results/*.json <file>`. If two files have the same case of a device, the last one counts.

`benchmark.py load --stress` checks stability instead: for 5 seconds per case, threads call hooked functions while hooks are removed and installed again, frooky stops, libraries load, or a hooked function throws or calls itself. A case passes if the app survives, no call is lost, and no thread waits longer than 2 seconds. Run it on all devices after a change to how hooks are installed, removed or called, for native hooks with `--runtime v8` too.

### Before a Release

Two scripts compare the working tree with the last release. They get it by its git tag, build it in a temporary folder, and run both versions on the same device with the same app. So only frooky differs, unlike in a comparison with the numbers of [Performance](./performance.md). They report and change nothing. Both take another version too, from `v0.13.0b1` on.

**What a hook records:**

```bash
uv run scripts/compile_agent.py --prod
uv run scripts/record_examples.py -a --compare                      # with the last release, or --compare <tag, branch or commit>
uv run scripts/record_examples.py -d emulator-5554 -k 03_decoders   # after a change to some examples, without a comparison
```

It records all [examples](./examples/README.md) of a platform on each device, 3 to 5 minutes with `--compare`. It needs the installed target apps and Appium, like the integration tests.

| Line            | Meaning                                                                                                                                                                                                           |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DOESN'T FIT`   | The `# Expected` comment names something that no event has, or says `none` for a method that has events. Or the example has no events, its run failed, or frooky doesn't accept its hook file. The exit code is 1 |
| `FAILED`        | The device couldn't be used, so none of its examples is checked. The exit code is 1                                                                                                                               |
| `NOT CHECKED`   | The device can't record the example, e.g. as its `offset` fits another build only. Check it by hand                                                                                                               |
| `CHANGED since` | The fields with other values than in the earlier version: `-` before, `+` now. Each one is either intended or a bug. The exit code stays 0                                                                        |
| `NOT COMPARED`  | The field differs between two recordings of the same version, e.g. random bytes                                                                                                                                   |
| `NEW since`     | The earlier version doesn't have this example                                                                                                                                                                     |

The comments are written for people, so the check only finds a text, key, value or number that no event has. It doesn't check the order or the number of the events. `objectId`, `address` and `fd` have another value in every run, so only their names are compared. The recordings are in `results/examples/<device>/<version>/`.

**How fast it is:**

```bash
uv run scripts/benchmark.py compare -a                              # with the last release, or with a version: compare v0.13.0b1 -a
uv run scripts/benchmark.py compare -d <id> --only hooks -k "<case>"   # again, for a case that is slower or unclear
```

- **It takes about 45 minutes** for six devices, and needs them and their computers alone. Don't edit the Python files of the working tree meanwhile.
- **Three runs per version,** in the order before, now, now, before, before, now, so that a device that gets warmer hits both versions the same. The middle run counts, so an outlier changes nothing. `--runs 2` is faster.
- **Slower or faster** is a case whose medians differ by more than 7%, if no run of one version is among those of the other one. If some are, it is **unclear**: measure it again. Everything else is the same.
- **Read the lists at the top first:** what got slower, what is unclear, and what has no result, about which the tables say nothing.
- **The median ratio of a device** below each table is about 1.00. If it isn't, the whole device or everything in frooky got slower or faster.
- **`--only hooks install load`** selects the benchmarks, by default `hooks` with the cases of the performance page, and `install`. `--only-report <folder>` shows the tables of an earlier comparison again.
- **The exit code** is 1 if a run gave no result or nothing could be compared, but 0 if something got slower.

## CI

| Workflow                                  | Runs                                                                                                         |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `verify-host.yml`                         | Every push: wheel, host unit tests, the static checks, generated schemas, standalone agent with all examples |
| `test-android.yml`                        | Agent and integration tests at the same time, on emulators with API 35 and API 36                            |
| `test-agent-ios.yml`, `test-host-ios.yml` | Agent and integration tests in an iOS Simulator on a macOS runner                                            |
| `build-target-apps-*.yml`                 | The target apps, cached until their sources change, with the commit of the base app                          |

- **The device workflows run only when a file their tests use changes,** as listed in their `paths:`. Add a file there when a test starts to depend on it.
- **The static checks** run locally too: `uv run scripts/format_and_lint.py`. A failed check prints its output and the command it ran.
- **More configurations** by hand (**Actions → Run workflow**): the host tests on Linux, macOS and Windows with Python 3.12 and 3.14, or other Android versions than API 35 and API 36.
- **The iOS jobs pin** macOS 26, Xcode 26.6 and the iOS 26.5 Simulator. Change them together.
- **Security:** no secrets, actions pinned to exact versions (Dependabot updates them), and tokens that can only read, except those of `sync-labels.yml`, which adds labels, and `publish.yml`, which uploads to PyPI. Pass values to `run:` scripts through `env:`, not as `${{ }}`.

## Releases

Publishing a GitHub release runs `publish.yml`, a draft doesn't:

| Release                            | Tag, e.g.   | "Set as a pre-release" | Who gets it                                          |
| ---------------------------------- | ----------- | :--------------------: | ---------------------------------------------------- |
| Stable                             | `v0.13.0`   |           ❌           | Everyone, with `pip install -U frooky`               |
| Preview (`a1`, `b1` or `rc1`, ...) | `v0.13.0b1` |           ✅           | Who asks for it, with `pip install frooky==0.13.0b1` |

The workflow stops if the tag and the box don't fit. A version can't be uploaded to PyPI twice, so the next preview is `b2`.

1. **Build:** the agent and the wheel, from the tag.
2. **Test:** this wheel on emulators with API 35 and API 36, then the host unit tests on Linux. The iOS tests aren't included: look at the last run of their workflows before you publish.
3. **Publish:** the same wheel, to PyPI with [trusted publishing](https://docs.pypi.org/trusted-publishers/) after a reviewer of the `pypi` environment approves. Don't upload from your own computer: its `frooky/agent/dist/` may hold another agent.
