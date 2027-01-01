# Probes

Diagnostic tools for developers of frooky. The agent never uses them: they aren't in its build, frooky never reads their reports, and no test or CI workflow runs them. A developer runs them by hand.

**`ios/`, the Swift ABI probe,** shows in which registers and where in memory Swift really passes each kind of value. It calls functions of the iOS target app with values that it can recognize, and searches for them without the rules that frooky uses for its hooks. It is needed:

- before frooky supports a new kind of Swift value or function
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

It writes one JSON report: where each value was, the layouts of the structs that it passes, and the versions of iOS, the app, Frida and Xcode that it was measured with.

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

The [`update-swift-abi`](../../../../.agents/skills/update-swift-abi/SKILL.md) skill says when to run the probe, how to compare its report with the [archived ones](../../../../docs/archive/swift-abi/README.md), and what to do then.
