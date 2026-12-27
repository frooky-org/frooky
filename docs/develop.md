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
  - [`slice`: Read the Part With the Data](#slice-read-the-part-with-the-data)
  - [Limits: Cut What Is Shown and What Is Read](#limits-cut-what-is-shown-and-what-is-read)
  - [Settings That Need No Code](#settings-that-need-no-code)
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
| A class or a struct of one app, by its fields or methods | Nothing in frooky: [`types`](./decoders.md#types-decode-all-values-of-a-type) in the hook file                                                         |
| A class of the platform by some of its fields or getters | An entry in the [registry](./under-the-hood/decoders.md#registries) of its language, e.g. `"java.net.URLConnection": { decoder: { fields: ["url"] } }` |
| What has to be computed or needs code to be read         | A decoder, as described here                                                                                                                           |

A decoder is a file that exports one function, `decode(value, settings)`. This example is for two classes of an app:

```kotlin
package com.example

class Point(val latitude: Double, val longitude: Double)
class Route(val name: String, val startedAt: Long, val points: List<Point>)
```

`types` can only show their fields, so the time is a number and each point an object. The decoder shows a date and one line per point.

**1. Write the decoder** in the `decoders/` folder of its language, here `frooky/agent/src/android/java/decoders/javaRouteDecoder.ts`:

```typescript
import type { Value } from "../../../shared/decoders/codeDecoder";

export function decode(route: Value) {
  return {
    name: route.field("name").text(),
    startedAt: new Date(route.field("startedAt")).toISOString(),
    points: route.field("points").items((point: Value) => `${point.field("latitude")}, ${point.field("longitude")}`),
  };
}
```

`route` is a [`Value`](../frooky/agent/src/shared/decoders/codeDecoder.ts): a reference to the object in the app, which works the same in every language. It reads a field or a text only when you ask for it, and never more than the limits of the hook file allow.

It returns only the value, as frooky adds the type. With `maxItems: 2`, the event has:

```json
{
  "type": "com.example.Route",
  "value": { "name": "Way to work", "startedAt": "2026-12-27T06:50:00.000Z", "points": ["47.37, 8.54", "47.38, 8.55", "[truncated at 2]"] }
}
```

**2. Read the value.** A number, a boolean and `null` of the app are the same in JavaScript, and a `long` beyond 2^53 is text. Everything else is a `Value`. Return it, and frooky shows it as always, or read it:

| Function                  | What it gives                                                                                                                    |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `field("name")`           | A field of an object or of a Swift struct, also a private one                                                                    |
| `call("getName")`         | What a method without arguments returns, or a property in Objective-C. It runs the method, so only call one that changes nothing |
| `text()`                  | A string, bytes as text, or the text of another object, e.g. its `toString()`. Up to `maxLength`, with `...` if there is more    |
| `bytes()`                 | Bytes as a `Uint8Array`, up to `maxLength`. The event shows `...` if there are more                                              |
| `items(show)`             | A list with what the function `show` returns for each element, up to `maxItems`, with `[truncated at 2]` if there are more       |
| `allText()`, `allBytes()` | The same without `maxLength`, for what needs all of it, e.g. a hash. They fail for a value with more than `maxBytesRead`         |

A `Value` can only be read while `decode()` runs, and an element only while `show` runs, as the app can free it afterwards.

**3. Cut what you build yourself.** The [limits](./decoders.md#decoder-settings) of the hook file apply to everything that `Value` reads, and `maxDepth` to what the decoder returns. Only a text or a list that the decoder makes itself, e.g. with `split()`, it has to cut itself: `decode(value, settings)` gets the limits as its second argument. A `Value` that the decoder returns is shown by the decoder of its type.

More about [`slice`](#slice-read-the-part-with-the-data), the [limits](#limits-cut-what-is-shown-and-what-is-read) and the [other settings](#settings-that-need-no-code) is below.

**4. Add it to the registry** of the language, here `javaRegistry.ts`. The key in `decoder` is its name in the log:

```typescript
import * as route from "./javaRouteDecoder";

"com.example.Route": { decoder: { route } }, // in JAVA_REGISTRY
```

[Rebuild the agent](#setup) and run `uv run frooky` to use it. frooky itself only includes decoders for classes of the platform, so keep one for a class of an app in your own build.

**5. Say when it can't show a value.** What the function does decides what happens next:

| `decode()`          | Then                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------ |
| Returns a value     | The event shows it                                                                                           |
| Returns `undefined` | The [next level](./decoder-resolution.md#the-four-levels) shows the value, e.g. by its text or its fields    |
| Throws              | The same, and frooky logs a warning once. Throw for a value that can't be read, instead of returning a guess |

A name that doesn't exist also throws, and the warning lists the ones that do: `com.example.Route has no field 'title', only name, points, startedAt`.

**6. Test it** with a real object in `javaRouteDecoder.test.ts`, see [Writing Agent Tests](#writing-agent-tests): the exact output, a small `maxLength` and `maxItems`, and that the object is the same as before.

**7. Document it** on the page of its language, e.g. in [Known Classes](./decoders-java.md#known-classes), if it is for a class of the platform.

Before you start, read the [requirements](../.agents/skills/add-decoder/SKILL.md#requirements): a decoder runs in the app, on its threads, so it must not change, block or crash the app. The same page has the details for each language, and how to give a decoder a name for hook files.

Real examples are [`javaByteBufferDecoder.ts`](../frooky/agent/src/android/java/decoders/javaByteBufferDecoder.ts) (short), [`javaCursorDecoder.ts`](../frooky/agent/src/android/java/decoders/javaCursorDecoder.ts) (calls methods with arguments) and [`certificateDecoder.ts`](../frooky/agent/src/ios/native/decoders/certificateDecoder.ts) (needs all bytes, iOS).

### `slice`: Read the Part With the Data

With [`slice`](./decoders.md#slice-decode-only-the-part-with-the-data), a hook file says which part of an array, a buffer or a pointer holds the data. Here, a packet starts with a header of 2 bytes, and `len` is the length of the data after it:

```yaml
javaClass: com.example.Radio
hooks:
  - method: send
    params:
      - ["byte[]", packet, { decoder: hex, slice: { length: len, offset: 2 } }]
      - [int, len]
```

A decoder that a hook file can name is a [decoder factory](../.agents/skills/add-decoder/SKILL.md#a-decoder-factory). It runs once per type, and returns the function that runs on every call. This is `hex`, without its part for numbers:

```typescript
import { toHex } from "../bytes";
import type { DecoderFactory } from "./decoderTypes";

const hex: DecoderFactory = ({ entry: { bytes }, settings: { maxLength } }) => {
  if (!bytes) return undefined; // it doesn't fit this type
  return (value, slice) => {
    const [data, hasMore] = bytes(value, maxLength, slice);
    return toHex(data) + (hasMore ? "..." : "");
  };
};
```

There are two slices, and the function only uses the second one:

|                        | `settings.slice`                                                     | The argument `slice`                     |
| ---------------------- | -------------------------------------------------------------------- | ---------------------------------------- |
| Holds                  | What the hook file says: a number, the name of a parameter or `$ret` | The values of this call, already decoded |
| For `send(packet, 10)` | `{ length: "len", offset: 2 }`                                       | `{ length: 10, offset: 2 }`              |
| For `send(packet, 32)` | `{ length: "len", offset: 2 }`                                       | `{ length: 32, offset: 2 }`              |

- **Never read a length from `settings.slice` during a call:** it can be the text `"len"`.
- **Never write to `settings`:** all calls of a hook share them.

**Read the counts.** Pass `slice` on to the functions of the entry (`bytes`, `text`, `list`), as `hex` does, and they apply it. Only a decoder that reads the memory itself needs the numbers, with `countArg()`. This is the one for a `struct sockaddr *`, shortened:

```typescript
import { countArg } from "../../decoders/decoderArgs";
import type { DecoderFactory } from "../../decoders/decoderTypes";
import { formatSockaddr, SOCKADDR_SIZE, sockaddrSize } from "./nativeFdDecoder";

const sockaddr: DecoderFactory = ({ entry: { bytes } }) => {
  if (!bytes) return undefined;
  return (address, slice) => {
    const length = countArg(slice, "length") ?? sockaddrSize(address);
    return formatSockaddr(address, Math.min(length, SOCKADDR_SIZE));
  };
};
sockaddr.sliceRoles = ["length"];
```

| In the call                                     | `countArg(slice, "length")`                 | The event shows                                               |
| ----------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------- |
| `10`                                            | `10`                                        | This part                                                     |
| The hook file has no `length`                   | `undefined`, so the decoder needs a default | What the decoder chooses, e.g. all up to the end of the array |
| A negative number, e.g. `-1` of a failed `read` | Throws                                      | `null`                                                        |
| `NULL`, e.g. an `int *` with the length         | Throws                                      | `null`                                                        |
| No whole number                                 | Throws                                      | `null`, and frooky logs a warning once                        |

Don't catch these errors: they mean that this call has no data, so frooky doesn't try the next decoder. A negative length that the caller passes for a C text is the exception. frooky leaves it out, and the decoder reads up to the terminator. For an array of a known size, `sliceBounds(slice, size)` gives the `start` and the `end`, cut to the array.

**Say what the decoder supports** with `sliceRoles`: `["length"]`, `["offset"]`, or `[]` for none. Without it, both work on every array, buffer and pointer. frooky skips a hook whose `slice` has a key that the decoder doesn't support, with a warning.

**In a file with `decode()`,** there is nothing to do: the functions of the value that read its text, bytes or elements apply the `slice`. Only its `handle`, for [other code of frooky](../.agents/skills/add-decoder/SKILL.md#a-decoder-with-code), is the start of the whole value.

### Limits: Cut What Is Shown and What Is Read

A decoder for this class of an app has to do with all four [limits](./decoders.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values):

```kotlin
class Message(val subject: String, val recipients: String, val body: ByteArray, val replyTo: Message?)
```

```typescript
import type { Settings, Value } from "../../../shared/decoders/codeDecoder";
import { truncateString } from "../../../shared/utils";

export function decode(message: Value, { maxLength, maxItems }: Settings) {
  // All of it, as a cut text would end with a wrong recipient.
  const recipients = message.field("recipients").allText().split(";");
  const shown = recipients.slice(0, maxItems).map((name: string) => truncateString(name, maxLength));
  if (recipients.length > maxItems) shown.push(`[truncated at ${maxItems}]`);
  return {
    subject: message.field("subject").text(),
    recipients: shown,
    body: message.field("body"),
    sha256: Checksum.compute("sha256", message.field("body").allBytes().slice().buffer),
    replyTo: message.field("replyTo"),
  };
}
```

With `{ maxLength: 14, maxItems: 2, maxDepth: 2 }`, the value in the event is:

```json
{
  "subject": "Re: Weekly mee...",
  "recipients": ["anna@test.org", "ben@test.org", "[truncated at 2]"],
  "body": "The meeting st...",
  "sha256": "aa3a947129cad4f95c1336e4c8a60e141631cfa9b51800ade48f92f8dd4ef2a2",
  "replyTo": {
    "subject": "Weekly meeting",
    "recipients": "[max depth reached]",
    "body": "The meeting st...",
    "sha256": "aa3a947129cad4f95c1336e4c8a60e141631cfa9b51800ade48f92f8dd4ef2a2",
    "replyTo": "[max depth reached]"
  }
}
```

- **`maxLength` is how much the event shows, `maxBytesRead` how much is read.** The hash is of the whole body, although the event only shows 14 bytes of it. Only use `allText()` and `allBytes()` if a part is no use, as the app waits meanwhile.
- **More than `maxBytesRead`:** they throw, and the next decoder shows the whole message, with a warning. A hash of a part would be wrong.
- **Don't compute with `text()`:** it can end with `...`, which is then part of your text.
- **A list or a text of your own** ends with the same markers: `[truncated at 2]`, and the `...` of `truncateString()`.
- **Values inside the value** have the same `maxLength`, `maxItems`, `maxBytesRead` and `byteFormat`, and one level of `maxDepth` less for each object or list around them. [`types`](./decoders.md#types-decode-all-values-of-a-type) of the hook file can set other ones for their type.
- **Every object and list that `decode()` returns is a level too.** The message is the first one, so its `recipients` and `replyTo` are the second.

A [decoder factory](../.agents/skills/add-decoder/SKILL.md#a-decoder-factory) also applies `maxDepth` itself.

### Settings That Need No Code

| Setting                                                                      | What happens                                                                                     | What it means for a decoder                                                                         |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| [`byteFormat`](./decoders.md#byteformat-choose-how-byte-buffers-are-decoded) | frooky shows a `Uint8Array` that `decode()` returns as text or hex                               | Return the bytes, not a text made of them. A factory calls `formatBytes(data, byteFormat, hasMore)` |
| [`objectId`](./decoders.md#objectid-follow-an-object)                        | frooky adds the id of the object next to what the decoder returns. Not for the objects inside it | Nothing. The id comes from `identity` in the entry of the type, which the rules give every object   |
| [`argFilter`, `returnFilter`](./filters-and-stack-traces.md#conditions)      | frooky compares what the decoder returns, and drops the call if it doesn't match                 | Names of fields and values that don't change from call to call are easier to filter                 |
| [`set`](./set-values.md)                                                     | frooky writes the new value, then decodes it as well                                             | It can run a second time for the same argument                                                      |
| [`direction`](./decoders.md#direction-declare-the-time-of-decoding)          | frooky decodes on entry, on return or both                                                       | The same. Keep nothing from one run to the next                                                     |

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
