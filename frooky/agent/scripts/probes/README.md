# Probes

Diagnostic tools for developers of frooky. The agent never uses them: they aren't in its build, frooky never reads their reports, and no test or CI workflow runs them. A developer runs them by hand.

**`ios/`, the Swift ABI probe,** shows in which registers and where in memory Swift really passes each kind of value. It calls functions of the iOS target app with values that it can recognize, and searches for them without the rules that frooky uses for its hooks. It is needed:

- before frooky supports a new kind of Swift value or function
- to check the rules with a new Xcode, iOS or Swift version
- when a Swift hook shows a wrong value, and it isn't clear whether the wrong register is read or the right one is decoded wrongly

It needs the iOS target app, in the iOS Simulator on a Mac or on an iPhone.

## The Swift ABI Probe

It isn't a test: frooky's agent tests check its hooks (`swiftHookManager.test.ts`, `swiftDecodingRules.test.ts`), also on a device (`npm run test:ios -- -U`).

It is a Frida script ([`swiftAbiProbe.ts`](./ios/swiftAbiProbe.ts)) that a small Node script ([`runSwiftAbiProbe.ts`](./ios/runSwiftAbiProbe.ts)) loads into the iOS target app. It has two parts.

**The type catalog** ([`swiftAbiCatalog.ts`](./ios/swiftAbiCatalog.ts)) has the kinds of values of its archived [measurements](../../../../docs/archive/swift-abi/README.md#measured-type-catalog), also in other orders and with more parameters than argument registers:

- Each entry is a function of the app's `MastgAbiCatalog` that returns what it gets. The app calls it with markers, values whose bits the probe looks for.
- The probe looks for each part of each value, e.g. both words of a `String`: in the registers (x0 to x8, x20, x21, d0 to d7 and s0 to s7) and the stack words on entry, and in the registers on leave, directly or at an address one of them holds.
- A value whose bits it can't predict, e.g. `nil` of a `String?`, it reports as "see the registers".
- The runner prints one line per entry, e.g. `String: x0, x1 -> x0, x1`.

**The special cases** are `self` of a struct, a nested type, and Apple's APIs, whose structs a library passes by address unless they are `@frozen`. Among them is CryptoKit's `HMAC<SHA256>.authenticationCode(for:using:)`, generic over its hash function and its data. They report the registers on entry and leave and the bytes at x8 of the functions they hook.

It writes one JSON report, with the layouts of the structs it passes, and where it was measured:

- `environment`, read in the app:
  - Frida's version and runtime
  - the iOS version, build and hardware model (`kern.osproductversion`, `kern.osversion`, `hw.machine`, `hw.model`)
  - in the simulator, the simulated device and its runtime (`SIMULATOR_*` variables); `kernel` is then the Mac's
  - for the app, `libswiftCore`, Foundation and CryptoKit, from the Mach-O header of each: architecture (arm64 or arm64e), platform, minimum OS and SDK, and library version
- `host`, `device` and `date`, from the runner: the platform, Node and Frida of the machine it ran on, Xcode's version if that is a Mac, and the device's OS

It has no device names, identifiers or paths, so a report can be added to the repository.

```bash
cd frooky/agent
npm run probe:ios:simulator                  # the app in the booted simulator on a Mac, launched with simctl
npm run probe:ios -- -U                      # the app on a USB device, spawned, e.g. to measure arm64e
npm run probe:ios -- -H 192.0.2.10:27042 -n Gadget  # an app with FridaGadget on a device, attached
npm run probe:ios -- -U -o device.json       # another report file than swift-abi-probe.json
```

- **The app** must be installed: the target app by default, another with `FRIDA_TEST_APP`. In the simulator, `DEVICE_UDID` picks another simulator than the booted one.
- **On a device,** spawning needs a jailbreak with frida-server, as for `npm run test:ios`. Without a jailbreak, `-n` or `-p` (with `-U`, `-D` or `-H`) attaches to a running app, e.g. with `FridaGadget`.
- **The exit code** is 1 only if the probe can't call one of the app's functions, or a function returns another value, e.g. a catalog function that didn't get its values back unchanged. What it measured is in the report either way.

No CI workflow runs the probe: a developer runs it, on a Mac for the simulator and on a device, when a new iOS, Xcode or Swift version comes out or frooky is to support a new kind of value. The [`update-swift-abi`](../../../../.agents/skills/update-swift-abi/SKILL.md) skill describes the steps.

The [archived reports](../../../../docs/archive/swift-abi/README.md) of December 2026, one of a Simulator and one of an iPhone, are there to compare a new one with.

Facts that frooky's hooks rely on belong in agent tests that check them through frooky's hooks, so that a change fails a test, not only the probe. Add a catalog entry only for a rule the catalog doesn't check yet, not for another type of a kind it has.
