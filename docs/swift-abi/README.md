# Swift ABI Measurements (iOS, Preview)

Where the compiler puts Swift values, measured in the iOS Simulator and on an iPhone, and the probe that measures it. This is the evidence for the rules in [Swift Calling Convention](../swift-abi.md).

> [!NOTE]
> **Optional reading.** You don't need this page to use frooky, to write hook files or to read the output: the pages of the [documentation index](../README.md) have all you need for that.

<!-- TOC -->

- [Measured: Type Catalog](#measured-type-catalog)
- [Measured: Apple's APIs](#measured-apples-apis)
  - [Return Values](#return-values)
- [Measured: Type Layouts](#measured-type-layouts)
- [Demangled Names of Apple's APIs](#demangled-names-of-apples-apis)
- [The Swift ABI Probe](#the-swift-abi-probe)

<!-- /TOC -->

## Measured: Type Catalog

This table is the evidence for [the rules](../swift-abi.md#the-rules), not a list of what frooky supports. Each row is the one value the [Swift ABI probe](#the-swift-abi-probe) passes to check one rule, and the rule holds for every type of that kind.

For example, `struct of 4 Ints` checks that any struct of up to 4 parts is passed in registers, and `Int?` checks the tag register of an `Optional` of a type that uses all its bit patterns.

- **How it was measured:** the target app's `MastgAbiCatalog` has one function per kind of value, which returns what it gets. The app calls it with markers, e.g. the Int `0x0A0A0A0A0A0A0A01` and the Double 1.5.
- **Where:**
  - iOS 27.2 Simulator, app built with the iOS 27.2 SDK, arm64: [`ios-simulator-arm64.json`](./ios-simulator-arm64.json)
  - iPhone12,8, iOS 27.2.1, arm64 app with arm64e frameworks: [`ios-device-arm64e.json`](./ios-device-arm64e.json)
- **What it leaves out:** the reports also list copies of a marker that the caller left in scratch registers such as x8 and in its own stack frame. This table lists only where the function gets and returns the value.

| Value                                                   | Argument                                                                                   | Returned                                               |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------ |
| `Int`                                                   | `x0`                                                                                       | `x0`                                                   |
| `Int8` -2, `Int32` -3                                   | `x0` = `0xfffffffe`, `0xfffffffd`: only the low bits count                                 | `x0`, the same                                         |
| `Int16` -4, `UInt8` 250, `UInt`, `Int64`                | `x0` = `0xfffffffc`, `0xfffffffa`, the whole word                                          | `x0`, the same                                         |
| `Bool`, enum without payload (`.blue`)                  | `x0` = 1, `x0` = 2 (the case's index)                                                      | `x0`                                                   |
| `Double`, `Float`                                       | `d0`, `s0`                                                                                 | `d0`, `s0`                                             |
| `String` "frooky", `Character` "A"                      | `x0`, `x1`                                                                                 | `x0`, `x1`                                             |
| `Int?` with a value, `nil`                              | `x0` = the Int, `x1` = 0; `x0` = 0, `x1` = 1                                               | the same                                               |
| `Int32?` -3, `nil`                                      | `x0`: the Int32 in bits 0 to 31, the tag in bits 32 to 39 (0; 1 for `nil`)                 | `x0`, the same                                         |
| `Double?` 1.5, `nil`                                    | `x0` = `0x3ff8000000000000`, `x1` = 0; `x0` = 0, `x1` = 1                                  | the same                                               |
| `String?` "frooky", `nil`                               | `x0`, `x1` as the String; `x0` = 0, `x1` = 0                                               | the same                                               |
| `Data?` of "frooky", `nil`                              | `x0` = the bytes, `x1` = `0x0006000000000000`; `x1` = `0xf0...0`                           | the same                                               |
| Optional of a class instance, `nil`                     | `x0` = the reference; `x0` = 0                                                             | the same                                               |
| Optional of a struct `(Double, Int)`, `nil`             | `x0` = `0x3ff8000000000000` (the Double as an integer), `x1` = the Int, `x2` = 0; `x2` = 1 | the same                                               |
| Optional of an enum without payload `.blue`, `nil`      | `x0` = 2; `x0` = 3, a case index the enum doesn't use                                      | the same                                               |
| enum with payloads `.ratio(1.5)`                        | `x0` = `0x3ff8000000000000`, `x1` = 0, `x2` = 1 (the tag)                                  | the same                                               |
| enum with payloads `.pair(Int, Int)`                    | `x0`, `x1` = the Ints, `x2` = 2                                                            | the same                                               |
| tuple `(Int, Double)`                                   | `x0`, `d0`                                                                                 | `x0`, `d0`                                             |
| struct of 4 Ints                                        | `x0` to `x3`                                                                               | `x0` to `x3`                                           |
| struct of 5 Ints                                        | the address of a copy in `x0`                                                              | at the address x8 held                                 |
| struct of two `Int32` -3 and 7                          | `x0` = `0x00000007fffffffd`: both in one register                                          | `x0`                                                   |
| struct of a `Bool`, an `Int8` and a `Float`             | `x0` = `0xfe01` (true in byte 0, -2 in byte 1), `s0` = 2.5                                 | `x0`, `s0`                                             |
| struct of a struct `(Double, Int)` and a `String`       | `d0`, `x0`, then the String in `x1`, `x2`                                                  | the same                                               |
| `Data` of "frooky"                                      | `x0` = the bytes, `x1` = `0x0006000000000000`                                              | the same                                               |
| `Date`, `URL`                                           | the address of a copy in `x0`: they aren't `@frozen`                                       | at the address x8 held; of a `Date`, `d0` holds a copy |
| `Array<Int>`, `Array<String>`, `Set<Int>`, `[Int: Int]` | `x0`, a reference                                                                          | `x0`                                                   |
| class instance                                          | `x0`, a reference                                                                          | `x0`                                                   |
| `self` of a class's instance method                     | `x20`, the reference; the arguments from `x0`                                              |                                                        |
| `inout Int`                                             | `x0` = its address                                                                         |                                                        |
| closure `(Int) -> Int`                                  | `x0` = its function, `x1` = its context, 0 without captures                                | (returns an Int: `x0`)                                 |
| generic `T` = `Int`                                     | `x0` = the address of the Int, `x1` = Int's type metadata                                  | at the address x8 held                                 |
| generic `T: Hashable` = `Int`                           | `x0` = its address, `x1` = metadata, `x2` = witness table                                  | at the address x8 held                                 |
| generic `D: DataProtocol` = `Data`                      | `x0` = its address, `x1` = metadata, `x2` = witness table                                  | at the address x8 held                                 |
| existential `any MastgShape` (a struct)                 | `x0` = the address of its 5 words                                                          | at the address x8 held                                 |
| existential of a class-only protocol                    | `x0` = the reference, `x1` = the witness table                                             | `x0`, `x1`                                             |
| `throws`                                                | `x21` = 0                                                                                  | `x21` = 0, or the error and `x0` = 0                   |
| `(Int, Double, Int)`, `(Double, Int, Int)`              | `x0`, `d0`, `x1`; `d0`, `x0`, `x1`                                                         |                                                        |
| `(Bool, String, Double)`                                | `x0`, `x1` and `x2`, `d0`                                                                  |                                                        |
| 9 Ints, 9 Doubles                                       | `x0` to `x7`, the 9th at `sp`; `d0` to `d7`, the 9th at `sp`                               |                                                        |
| 7 Ints and a struct of 2 Ints                           | `x0` to `x6`, the struct's first Int in `x7`, its second at `sp`                           |                                                        |

## Measured: Apple's APIs

The same rules, checked on calls of Apple's frameworks as the app's compiled code makes them, e.g. that a struct of a library that isn't `@frozen` is passed by address even if it is 8 bytes. frooky hooks other APIs of these frameworks the same way: the hooks of `docs/examples/ios/swift/` and their agent tests are on APIs the probe never measured.

Measured by the [Swift ABI probe](#the-swift-abi-probe) in the iOS target app's `MastgSwiftApis`, with the registers on entry of each function. The reports are the two of the [type catalog](#measured-type-catalog), measured with Frida 17.31.1 (Simulator) and 17.31.0 (iPhone).

| Call                                                       | Registers on entry                                                                                                                                          | Rule                                                                                                                                                                                           |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MastgSwiftApis.passMixed(MastgMixed(0.5, 8))`             | `d0` = 0.5, `x0` = 8                                                                                                                                        | A small struct is split into its fields: integers into x registers, floating-point into d ones                                                                                                 |
| `MastgMixed(0.5, 8).scaled(by: 3)`                         | `x0` = 3, `x1` = 8, `d0` = 0.5                                                                                                                              | `self` of a struct passed directly follows the arguments, split like them; it isn't in x20                                                                                                     |
| `MastgCrypto.Legacy.Checksum.of("frooky")`                 | `x0` = `0x796b6f6f7266` (the bytes of "frooky"), `x1` = `0xe600000000000000` (small, ASCII, 6 bytes)                                                        | A `Swift.String` takes two x registers                                                                                                                                                         |
| `Date(timeIntervalSinceNow: 60)`                           | `d0` = 60                                                                                                                                                   | A `Double` is in a d register                                                                                                                                                                  |
| `URL(string: "https://mas.owasp.org/?token=abc")`          | `x0` = `0xd000000000000020` (32 bytes), `x1` = the string's storage                                                                                         | `__shared` changes nothing about the registers                                                                                                                                                 |
| `SymmetricKey(size: .bits256)`                             | `x0` = an address on the stack                                                                                                                              | `SymmetricKeySize`, 8 bytes and POD, is passed by address: it is resilient                                                                                                                     |
| `md5.update(bufferPointer:)` of `Insecure.MD5` (simulator) | `x0`, `x1` = start and end of the 6 bytes, `x20` = the address of `md5`                                                                                     | `self` of a struct passed by address is that address, in x20                                                                                                                                   |
| `md5.finalize()`                                           | `x20` = the address of `self`                                                                                                                               | the same                                                                                                                                                                                       |
| `Data("frooky swift".utf8).write(to: url)`                 | `x0` = an address on the stack (`url`), `x1` = 0 (`options`), `x2`, `x3` = the `Data`, `x21` = 0                                                            | `URL` is passed by address, `Data` directly in two registers, as `self` after the arguments                                                                                                    |
| any `throws` function, e.g. `Data.write(to:options:)`      | `x21` = 0                                                                                                                                                   | The error register is cleared on entry                                                                                                                                                         |
| `HMAC<SHA256>.authenticationCode(for: data, using: key)`   | `x0`, `x1` = the addresses of the `Data` and the key<br>`x2`, `x3` = metadata of `SHA256` and `Data`<br>`x4` (by its position), `x5` = their witness tables | Generic values by address<br>Then the metadata of the type's and the method's generic parameters<br>Then their witness tables: `x5` is the `Data : DataProtocol` table `passDataProtocol` gets |

`self` of a class method is in x20, which frooky reads for the `hashCode` of an event. Static methods of structs and enums get no `self`.

### Return Values

A function returns a value passed directly in the registers it would pass it in as an argument, and writes one passed by address to the address its caller puts in x8. The probe logs the registers on leave and the bytes at the address x8 held on entry:

| Call                                       |  x8 on entry   | Returned                                                                                  |
| ------------------------------------------ | :------------: | ----------------------------------------------------------------------------------------- |
| `MastgMixed(0.5, 8).scaled(by: 3)`         | not an address | `x0` = 12                                                                                 |
| `Date(timeIntervalSinceNow: 60)`           |   an address   | the `Date`, 8 bytes, the seconds since 2001, at x8: it isn't `@frozen`; `d0` holds a copy |
| `URL(string: "https://mas.owasp.org/...")` |   an address   | the `Swift.Optional<Foundation.URL>`, 16 bytes, at x8                                     |
| `Insecure.MD5()`                           |   an address   | the `MD5`, 8 bytes, a reference to its state, at x8                                       |
| `md5.finalize()`                           |   an address   | the `Insecure.MD5Digest` at x8: its 16 bytes are the digest                               |
| `SymmetricKey(size: .bits256)`             |   an address   | the `SymmetricKey`, 8 bytes, a reference to the key, at x8                                |

The caller passes the address it put in x8 for `Insecure.MD5()` in x20 as `self` to `update(bufferPointer:)`: the `MD5` stays in the caller's stack frame.

## Measured: Type Layouts

From the value witness tables, measured by the probe for the structs it passes. frooky reads the layout of every other type from its metadata the same way, at run time:

| Type                       |        Defined in        | Size | POD | Bitwise takable |
| -------------------------- | :----------------------: | :--: | :-: | :-------------: |
| `MASTestApp.MastgMixed`    | `MASTestApp.debug.dylib` |  16  | ✅  |       ✅        |
| `MASTestApp.MastgFourInts` | `MASTestApp.debug.dylib` |  32  | ✅  |       ✅        |
| `MASTestApp.MastgFiveInts` | `MASTestApp.debug.dylib` |  40  | ✅  |       ✅        |
| `Foundation.Date`          |       `Foundation`       |  8   | ✅  |       ✅        |
| `Foundation.URL`           |       `Foundation`       |  16  | ❌  |       ✅        |
| `Foundation.Data`          |       `Foundation`       |  16  | ❌  |       ✅        |
| `CryptoKit.Insecure.MD5`   |       `CryptoKit`        |  8   | ❌  |       ✅        |
| `CryptoKit.SymmetricKey`   |       `CryptoKit`        |  8   | ❌  |       ✅        |

- With Xcode's debug dylib setting, a Debug build of the target app has its code in `MASTestApp.debug.dylib`, otherwise in `MASTestApp`.
- In the simulator, the app and Apple's frameworks are arm64 (CPU subtype 0). On a device, user apps are arm64 while Apple's frameworks in the dyld shared cache are arm64e (CPU subtype `0x80000002`).
- Every layout and register location in [`ios-device-arm64e.json`](./ios-device-arm64e.json) matches the simulator's. Only `md5.update(bufferPointer:)` wasn't entered on the device, so its row in [Apple's APIs](#measured-apples-apis) is measured in the simulator alone.
- frooky strips pointer authentication bits (`strip()`) when reading metadata, value witness tables and indirect descriptors.

## Demangled Names of Apple's APIs

`swift_demangle` writes what the documentation of an API leaves out:

- ownership: `Foundation.URL.init(string: __shared Swift.String) -> Swift.Optional<Foundation.URL>`
- generic types without the sugar of Swift: `Swift.Optional<Foundation.URL>`, `Swift.Dictionary<K, V>`
- `inout`, `throws` and generic parameters: `Foundation.URL.init<A where A: Foundation.ParseStrategy, A.ParseOutput == Foundation.URL>(_: A.ParseInput, strategy: A) throws -> Foundation.URL`
- Objective-C types: `Foundation.Data.write(to: Foundation.URL, options: __C.NSDataWritingOptions) throws -> ()`

A type's name alone can match types of several modules, also of private frameworks: `SymmetricKey` names `CryptoKit.SymmetricKey` and `CryptoKitPrivate.SymmetricKey`.

## The Swift ABI Probe

The probe finds out where a function's values really are, without frooky's rules: it calls functions with markers, values with bit patterns it can recognize, and searches the registers and the stack for them. It is how the rules were checked, and it is for:

- checking a rule, e.g. for typed throws, parameter packs, or `async` functions
- measuring a new platform or toolchain, e.g. a device's arm64e frameworks or a new iOS version
- finding the cause when an agent test of a Swift hook fails and it isn't clear whether the bridge reads the wrong register or frooky decodes the right one wrongly

It isn't needed to hook anything: frooky never reads its reports, and a function or type that isn't in them is hooked by the same rules. Neither is it a test: frooky's agent tests check its hooks (`swiftHookManager.test.ts`, `swiftDecodingRules.test.ts`), also on a device (`npm run test:ios -- -U`).

It is a Frida script ([`swiftAbiProbe.ts`](../../frooky/agent/scripts/probes/ios/swiftAbiProbe.ts)) that a small Node script ([`runSwiftAbiProbe.ts`](../../frooky/agent/scripts/probes/ios/runSwiftAbiProbe.ts)) loads into the iOS target app. It has two parts.

**The type catalog** ([`swiftAbiCatalog.ts`](../../frooky/agent/scripts/probes/ios/swiftAbiCatalog.ts)) has the kinds of values in the [table above](#measured-type-catalog), also in other orders and with more parameters than argument registers:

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

No CI workflow runs the probe: a developer runs it, on a Mac for the simulator and on a device, when a new iOS, Xcode or Swift version comes out or frooky is to support a new kind of value. The [`update-swift-abi`](../../.agents/skills/update-swift-abi/SKILL.md) skill describes the steps.

The reports this page is based on are in this folder, one per kind of device and architecture, e.g. `ios-simulator-arm64.json` or `ios-device-arm64e.json`. Both were measured by attaching to the app's `FridaGadget` from a Linux host (`-H`), so their `host` names no Xcode. Replace one when a probe of the same kind measures something else, and update this page with it.

Facts that frooky's hooks rely on belong in agent tests that check them through frooky's hooks, so that a change fails a test, not only the probe. Add a catalog entry only for a rule the catalog doesn't check yet, not for another type of a kind it has.
