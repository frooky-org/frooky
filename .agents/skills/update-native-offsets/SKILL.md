---
name: update-native-offsets
description: Use after changing or rebuilding a native target app (e.g. tests/target-apps/android/value-passing-native/cpp/*.c, or tests/target-apps/ios/value-passing/MastgTest.swift or Xcode), or when frooky skips an example's `offset:` hook with "The offset points into the section ...". Updates the function offsets in docs/examples.
---

# Update the offsets in the examples

A hook with `offset:` fits only one build of a library: any change to the code moves the functions. The tests only notice a part of it, namely whether the offsets of `02_hook_by_offset.yaml` point into code on x86_64, so check all files by hand.

Find them with `grep -rn "offset:" docs/examples`. In `docs/examples/`:

- **`android/native/01_basic_hooking/02_hook_by_offset.yaml`** (x86_64, as the emulator of CI): `receive_int` and `receive_short` in `libreceiveFundamentalValue.so`, also in its `# Expected` comment.
- **`android/native/09_custom_scripts/01_crash.yaml`** (x86_64): `receive_cstring` and `receive_utf8` in `libreceiveString.so`, and one offset that has to lie in `.rodata`, so that frooky rejects it.
- **`ios/swift/08_stripped_apps/04_offsets.yaml`** (arm64 of the Simulator, as the runners of CI): `MastgLicense.isValid(_:)` in `MASTestApp`, the binary of `value-passing-release`. It moves with `MastgTest.swift`, `MastgSDK.swift` and Xcode.

Each hook names its function in a comment next to it: keep that, so that the next update knows the symbol.

## Android

1. Build and install: `uv run scripts/target_apps.py build -p android <app> && uv run scripts/devices.py install <app>`.
2. Read the offsets and the sections:

   ```bash
   LIB=tests/target-apps/android/<app>/build/app/build/intermediates/stripped_native_libs/debug/stripDebugDebugSymbols/out/lib/x86_64/<lib>.so
   nm -D --defined-only $LIB          # function offsets
   readelf -SW $LIB                   # section ranges, e.g. for the .rodata offset
   readelf -p .rodata $LIB            # pick an offset at the start of a string
   ```

3. Update every offset and the comments that repeat it (`# Expected`, "0x... lies in .rodata"). Keep the format: a quoted string such as `"0x00000000000012D0"` shows the string form and keeps its 16 digits.
4. On a device, run the examples in one run, except `01_crash.yaml`, which crashes the app. No hook may be `not found` beyond those that are rejected on purpose. In doubt, compare an offset with the running app: `Process.getModuleByName(m).getExportByName(s).sub(m.base)`.

## iOS

1. On a Mac, build and install: `uv run scripts/target_apps.py build -p ios value-passing-release && uv run scripts/devices.py install value-passing-release`.
2. The binary has no symbols, but its dSYM does. The offset is the address minus the `vmaddr` of `__TEXT`, usually `0x100000000`:

   ```bash
   PRODUCTS=tests/target-apps/ios/value-passing-release/build/derived-data-simulator/Build/Products/Release-iphonesimulator
   DWARF=$PRODUCTS/MASTestApp.app.dSYM/Contents/Resources/DWARF/MASTestApp
   nm -arch arm64 --defined-only $DWARF | xcrun swift-demangle | grep 'MastgLicense.isValid'
   otool -arch arm64 -l $PRODUCTS/MASTestApp.app/MASTestApp | grep -A3 'segname __TEXT' | grep vmaddr
   ```

   - **Without a dSYM,** the output of the linker before stripping has the symbols too: `build/derived-data-simulator/Build/Intermediates.noindex/MASTestApp.build/Release-iphonesimulator/MASTestApp.build/Objects-normal/arm64/Binary/MASTestApp`.
   - **Without a Mac,** read it from the running app: start it with `uv run scripts/devices.py restart -d ios-simulator --bundle-id value_passing_release.frooky.target.app`, and search `__text` of `MASTestApp` with `Instruction.parse()` for the code of `code % 97 == 1`. It starts with `mov x8, #0xa8e9`, has `mov w9, #0x61` and ends with `cset w0, eq` and `ret`. The offset is its address minus `module.base`. On an iPhone it is another one.

3. Write it as a YAML number, e.g. `offset: 0x4a2c`.
4. Run the example in the Simulator, press "Start", and check the event: `code` is `9701` and `returnValue` is `true`.
