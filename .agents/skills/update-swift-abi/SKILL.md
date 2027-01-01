---
name: update-swift-abi
description: Use on a Mac after a new Xcode, iOS or Swift version, to support a new kind of Swift value or function (e.g. typed throws, noncopyable types), when a Swift hook of an Apple API is skipped because frooky doesn't know where a type of the SDK is passed (e.g. `could not resolve type __C.…`), or when a Swift hook shows a wrong value and it isn't clear whether the register or the decoder is wrong. Regenerates the tables of the iOS SDK and runs the Swift ABI probe.
---

# Update frooky's Swift ABI

frooky hooks Swift by rules: `frida-swift-bridge` lays out each type by its metadata at run time and lowers its registers by the calling convention (`attachSwiftHook()` in `hook/swiftHook.ts`). Files named without a path are in `frooky/agent/src/ios/swift/`. Three things that the running app can't tell come from the iOS SDK, as tables that `generate_ios_sdk_tables.py` writes with [those of the C functions](../../../scripts/AGENTS.md#generated-sdk-tables):

- **`frozenSwiftTypes.generated.ts`:** the `@frozen` structs and enums of Apple's Swift modules, which callers pass in registers. All others are passed by address. From the `.swiftinterface` files.
- **`importedCTypes.generated.ts`:** the C enums, option sets and typed constants that Swift imports, by the C type they are passed as, e.g. `__C.NSURLRequestCachePolicy`. Swift keeps no metadata of them in the framework that declares them. From the C headers.
- **`frooky/ios-enums.json`:** the names and values of the C enums, for `{ constant: { enum: LAPolicy } }`. Only the host and the standalone build use it. `scripts/sdk_tables_lib/_c_enums.py` finds the names, and clang computes the values.

**The ABI doesn't change:** it is stable on Apple platforms, and a new version only adds rules for new features. A difference in an existing rule is most likely a bug in frooky, a type missing from a table, or a mistake in the catalog.

## What to run

- **A new Xcode:** [the tables](#1-the-tables-of-the-sdk), then the agent tests.
- **A new `frida-swift-bridge`, iOS or Swift:** the agent tests. The probe only if a hook then shows a wrong value.
- **`could not resolve type: __C.…`, or a `@frozen` struct passed by address:** the tables. If the type still isn't in them, fix the script.
- **A wrong value whose cause isn't clear:** [the probe](#2-measure-with-the-probe), which shows where the value really is.
- **A new kind of value or function,** e.g. one in "Limits of Swift Hooks" (`docs/hook-declaration.md`), typed throws, `~Copyable` types or parameter packs: add it to the catalog first, measure, then support it.
- **Another type of a kind that the catalog has:** nothing, as it has one entry per rule, not per type.

No CI workflow does any of this. It needs a Mac with Apple silicon and the newest Xcode (`xcode-select` or `DEVELOPER_DIR`). The probe also needs the target app `value-passing` in a booted simulator or on a device ([Test Setup](../../../docs/develop.md#test-setup)), and `npm ci` in `frooky/agent`.

## 1. The tables of the SDK

```bash
uv run scripts/generate_ios_sdk_tables.py           # from the iOS Simulator SDK of the selected Xcode; --check only compares
git --no-pager diff --stat frooky/ios-enums.json 'frooky/agent/src/ios/*.generated.ts'
```

- **Use the final version of the newest Xcode,** as Apple can change new enums until a beta ends. One table serves every iOS version: a new SDK only adds types, and what is `@frozen` stays so.
- **C types that were left out:** add each to `C_TYPE_KINDS` with its kind, and run the script again.
- **`Changed: ...`** names what an existing hook file would notice, e.g. a renamed constant: mention it in the release notes.
- **`Same value, compare the meaning: ...`:** frooky shows the first constant. If they don't mean the same, add the enum to `scripts/native_functions/enums.yaml`, and run the script again.
- **Read the diff.** New types and types that move between modules (`SwiftUI` to `SwiftUICore`) are fine. One that disappears from `frozenSwiftTypes` although the SDK has it is a bug of the parser, as a new compiler can write declarations differently, e.g. `extension Combine::Subscribers`. Compare with `<sdk>/System/Library/Frameworks/<Module>.framework/Modules/<Module>.swiftmodule/arm64-apple-ios-simulator.swiftinterface`, and fix `frozen_types()` in the script.

## 2. Measure with the probe

Read [its README](../../../frooky/agent/scripts/probes/README.md) first. It calls functions of the app with markers, values that it can recognize, and searches the registers and the stack for them, without the rules of frooky.

```bash
cd frooky/agent                                                                # git ignores swift-abi-probe*.json
npm run probe:ios:simulator -- -o swift-abi-probe-simulator.json
npm run probe:ios -- -U -o swift-abi-probe-device.json                         # spawns the app on a USB device
npm run probe:ios -- -H <ip>:27042 -n Gadget -o swift-abi-probe-device.json    # attaches to an app with Gadget
```

Exit code 1 means that a function couldn't be called or returned another value. Fix the app or the catalog first, since that is no measurement.

**Compare** each report with the archived one of the same kind, from the repository root, and the simulator's with the device's:

```bash
python3 - docs/archive/swift-abi/ios-simulator-arm64.json frooky/agent/swift-abi-probe-simulator.json <<'PY'   # device: ios-device-arm64e.json
import json, sys
old, new = (json.load(open(path)) for path in sys.argv[1:3])
first = lambda entry: [(arg.get("summary") or "").split("|")[0] for arg in entry.get("arguments", [])]
before = {entry["label"]: entry for entry in old["catalog"]}
for entry in new["catalog"] + new["specialCases"]:
    if not entry.get("ok"):
        print("NOT OK", entry["label"])
for entry in new["catalog"]:
    label = entry["label"]
    if label not in before:
        print("NEW", label, first(entry))
    elif first(entry) != first(before[label]):
        print("DIFF", label, first(before[label]), "->", first(entry))
print("GONE", sorted(set(before) - {entry["label"] for entry in new["catalog"]}))
PY
```

- **A `summary`** lists every place where a marker was found, e.g. `x0|x8|sp+0x38`. Only the first one counts: the others are copies that the caller left in scratch registers and its stack frame. Where the first ones differ, read `registersOnEntry`.
- **The special cases** (Apple's APIs) have no summary: compare their registers with "Measured: Apple's APIs" in `docs/archive/swift-abi/README.md`. The archive is from before `frida-swift-bridge` 4: don't update it.

## 3. Act on what differs

**An existing rule:**

1. A type of Apple's that moved from by address to registers is likely `@frozen` now, and a C type that the bridge can't lay out is missing from `importedCTypes`: regenerate the tables.
2. Otherwise check `frida-swift-bridge` (`runtime/calling-convention.ts`, `runtime/interceptor.ts`, `abi/instance.ts`), `hook/swiftHook.ts`, `swiftBridgeWorkarounds.ts`, and for the decoding `swiftDecodingRules.ts`, `swiftValues.ts` and `swiftDecoderResolver.ts`.
3. Change the rule or the workaround, not one type: frooky has no list of types besides the tables. If older iOS versions behave differently, go by what the metadata or the runtime says, not by the iOS version.

**A new kind of value or function:**

1. In `MastgAbiCatalog` (`tests/target-apps/ios/value-passing/MastgTest.swift`), add a `pass...` function and a `call...` function that calls it with the markers, with a comment and a row in the app's README.
2. Add an entry to `CATALOG` in `frooky/agent/scripts/probes/ios/swiftAbiCatalog.ts`, see the comments at its top.
3. Install the app again, and measure in the simulator and on a device.
4. Read the rule from the measurement together with Swift's `docs/ABI/`, Clang's `SwiftCallingConv.cpp` and LLVM's AArch64 calling convention.
5. Implement it. If frooky can't support it yet, skip the method with a warning that says why.

## 4. Test and record

- **Test each rule through frooky's hooks,** so that a mistake fails a test and not only the probe: an event test of the catalog function in `hook/swiftHookManager.test.ts` (`eventsOfCallers` with `CATALOG`), unit tests of a decoder or workaround next to it, and an example with a call in `MastgSwiftApis` if the rule shows in Apple's APIs.
- **Run** `npm run test:ios:simulator` and `npm run test:ios -- -U` on a Mac, or `uv run scripts/devices.py test-agent -d <ios-id>` in the devcontainer, and the Android tests if shared code changed.
- **Describe** a workaround in its numbered block in `swiftBridgeWorkarounds.ts`, how frooky uses the bridge in `docs/under-the-hood/swift.md`, and what users notice in `docs/hook-declaration.md` ("Limits of Swift Hooks") and `docs/decoders/swift.md`. Describe a rule, and name a type only as its example.
- **Never format the generated tables,** or `--check` calls them outdated. `npm run format` skips them, but `npx prettier` in `frooky/agent` doesn't skip `frooky/ios-enums.json`.
