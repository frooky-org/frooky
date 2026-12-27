# Swift Calling Convention (iOS, Preview)

**Optional reading** for developers of frooky: you don't need this page to use frooky, to write hook files or to read the output. For that, see [Swift Hook Declaration](./swift-hook-declaration.md).

What frooky needs to hook Swift functions: where a Swift function is, what its types are, in which registers or memory its values are, and how to decode them.

frooky hooks Swift methods with the v4 preview of [frida-swift-bridge](https://github.com/frida/frida-swift-bridge) (`Swift.Interceptor.attach` / `attachAsync`, wrapped by `attachSwiftHook()` in [`swiftHook.ts`](../frooky/agent/src/ios/swift/hook/swiftHook.ts)), and reads the resulting values in [`swiftValues.ts`](../frooky/agent/src/ios/swift/decoders/helpers/swiftValues.ts).

> [!IMPORTANT]
> frooky hooks and decodes Swift **by rules, not by a list of known functions or types**. For a method it finds, it
>
> 1. reads the parameter and return types from the method's demangled symbol,
> 2. reads the layout of each type from the Swift runtime's metadata in the running app,
> 3. applies the rules of the calling convention to that layout.
>
> This works for types frooky has never seen: the app's own, and those of any Apple framework, e.g. `Calendar.range(of:in:for:)`, which no part of frooky names.
>
> The functions and types this page names are examples that check a rule: one per rule, measured by the [Swift ABI probe](./swift-abi/README.md#the-swift-abi-probe) or tested by an agent test. They aren't what frooky is limited to. What frooky can't hook or decode yet is in [Open Questions](#open-questions).

<!-- TOC -->

- [Four Layers](#four-layers)
  - [Locate](#locate)
  - [Signature](#signature)
  - [ABI](#abi)
  - [Decode](#decode)
- [The Rules](#the-rules)
- [ABI Matrix](#abi-matrix)
- [Passed Directly or by Address](#passed-directly-or-by-address)
  - [How a Value Is Split](#how-a-value-is-split)
  - [Decoding a Type That Isn't Frozen](#decoding-a-type-that-isnt-frozen)
- [Open Questions](#open-questions)

<!-- /TOC -->

## Four Layers

To record a call of a Swift method, frooky does four tasks, one after the other. Each one is a layer: it needs the result of the layer before it. Every layer uses `frida-swift-bridge`, imported as `Swift`, for access to the Swift runtime; frooky adds what the bridge doesn't do.

| Layer                   | Task                                                                           | Bridge API                                          | What frooky adds                                                        |
| ----------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------- | ----------------------------------------------------------------------- |
| [Locate](#locate)       | Find the method's code.                                                        | `swiftTypes()`, `enumerateTypeContextDescriptors()` | `findTypeMethods()`, matching to the hook file                          |
| [Signature](#signature) | Get the types of its arguments and return value.                               | `Swift.demangle()`                                  | `parseSwiftMethodSignature()`                                           |
| [ABI](#abi)             | Find each value in the registers or memory when the method starts and returns. | `Swift.Interceptor.attach`, `attachAsync`           | Two SDK tables, a register reader for imported C types and plain values |
| [Decode](#decode)       | Turn each value into the event's JSON.                                         | Reads each value into JavaScript                    | Swift decoders, unwrapping `Optional`s and `Character`s                 |

### Locate

- **Bridge:** gives the type descriptors of the loaded modules:
  - `swiftTypes(filter)` those whose name fits a filter, in all modules, with Frida's `ApiResolver("swift")`.
  - `enumerateTypeContextDescriptors(module)` those in the `__swift5_types` and `__swift5_types2` sections of one module. frooky uses it for modules that load later ([Resolve the Type](./under-the-hood/swift.md#resolve-the-type)).
- **frooky:** finds each type's methods and their addresses in the module's symbols and exported functions, also methods the module doesn't export (`findTypeMethods()` in [`swiftMethodSymbols.ts`](../frooky/agent/src/ios/swift/swiftMethodSymbols.ts), see [Possible Upstream Enhancements](./under-the-hood/swift-bridge.md#possible-upstream-enhancements)), and matches them to the hook file's declarations.

### Signature

- **Bridge:** `Swift.demangle()` demangles the method's symbol, e.g.

  ```text
  $s10Foundation4DataV5write2to7optionsyAA3URLV_So20NSDataWritingOptionsVtKF
  Foundation.Data.write(to: Foundation.URL, options: __C.NSDataWritingOptions) throws -> ()
  ```

- **frooky:** parses the demangled symbol with the bridge's `parseSwiftSignature()` into argument labels, parameter types and the return type (`parseSwiftMethodSignature()` in [`swiftMethodDeclaration.ts`](../frooky/agent/src/ios/swift/swiftMethodDeclaration.ts)).

### ABI

- **Bridge:** `Swift.Interceptor.attach` (`attachAsync` for an `async` method) hooks the method and finds each value by the layout of its type, from the Swift runtime's metadata in the app, and [the rules](#the-rules) of the calling convention.
- **frooky:**
  - Two tables of the iOS SDK for what the app can't tell: which of Apple's types are `@frozen`, passed to `Swift.markFrozen()`, and the C types of imported C enums ([Passed Directly or by Address](#passed-directly-or-by-address)).
  - The workaround of Issue 2 in [`swiftBridgeWorkarounds.ts`](../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts) ([Bugs Worked Around in frooky](./under-the-hood/swift-bridge.md#bugs-worked-around-in-frooky)): a register reader for methods with imported C types, which the bridge can't hook.

### Decode

- **Bridge:** reads each value into JavaScript: a number or string, an object of a struct's fields, or a `SwiftObject` that refers to the value in memory.
- **frooky:**
  - Swift decoders ([`swiftRegistry.ts`](../frooky/agent/src/ios/swift/decoders/framework/swiftRegistry.ts), [`swiftDecodingRules.ts`](../frooky/agent/src/ios/swift/decoders/framework/swiftDecodingRules.ts)) turn that into the event's JSON, e.g. a `Data` into UTF-8 text or hex, or a `URL` into its string.
  - `Optional`s are unwrapped (Issue 1 of the [bugs](./under-the-hood/swift-bridge.md#bugs-worked-around-in-frooky)), and `Character`s and `CGFloat`s taken out of their struct (Issue 3 of the [added features](./under-the-hood/swift-bridge.md#features-added-in-frooky)).

The rest of this page is about the ABI layer: the rules of the calling convention. [Swift ABI Measurements](./swift-abi/README.md) has the measurements that checked them, and [Workarounds for the Swift Bridge](./under-the-hood/swift-bridge.md) what the bridge does differently. How frooky locates methods and decodes values is in [Under the Hood: Swift Hooks](./under-the-hood/swift.md).

## The Rules

The rules of the calling convention are spread over several sources:

- Arm's AAPCS64, and Apple's deviations from it ("Writing ARM64 code for Apple platforms")
- the Swift registers of LLVM's AArch64 backend: `swiftself` in x20, `swifterror` in x21, `swiftasync` in x22
- Clang's `SwiftCallingConv.cpp`, which splits a value into registers
- the Swift compiler's `lib/IRGen`
- the Swift repository's `docs/ABI/`, which explains them, but not completely

The Swift 5 ABI is stable on Apple platforms: new Swift features add rules, existing rules don't change.

The registers of a value follow from its type's layout and the parameters before it, whatever the type is:

- **Each value is split into parts.** Integer parts in the same 8 bytes are merged into one ([Passed Directly or by Address](#passed-directly-or-by-address)).
  - A struct or tuple is split into its fields, a `String` into its two words, an `Optional` into its value and a tag.
  - An enum with payloads is split into the words of its largest payload, as integers even for a `Double` payload, and a tag.
- **Each part takes the next free register:** integer and pointer parts from x0 to x7, floating-point parts from d0 to d7. The two counters are independent, so the order of the parameters changes the registers by this rule alone. A part narrower than its register is in its low bits; of a `Bool`, only bit 0 counts.
- **Parts that find no free register go to the stack** from `sp`, one by one: a struct can start in x7 and end on the stack, unlike a C struct, which AAPCS64 puts on the stack whole.
- **A value of more than 4 parts is passed by address,** and returned at the address the caller puts in x8. So is a struct or enum of a library that isn't `@frozen`, whatever its size.
- **A return value passed directly** is in the registers of a first argument.
- **`self`** of a class method is in x20, as is `self` of a struct passed by address. `self` of a struct passed directly follows the arguments.
- **A throwing function** gets x21 = 0 and returns the error in it.
- **A generic value is passed by address.** After the arguments come the type metadata of each generic parameter, then a witness table per protocol constraint. A library built for library evolution, as Apple's frameworks are, instantiates the witness tables of its conformances at run time, e.g. `Data : DataProtocol`: they have no symbol, the Swift runtime gives them (`swift_conformsToProtocol`).
- **An existential** (`any P`) is a 3-word buffer for the value, its type's metadata and a witness table per protocol: 5 words, so passed by address. One of a class-only protocol is the reference and the witness tables.

`frida-swift-bridge` implements these rules at run time, from the Swift metadata in the target process. frooky adds two generated tables of the iOS SDK for what the metadata doesn't say:

- `frozenSwiftTypes.generated.ts`, passed to `Swift.markFrozen()`
- `importedCTypes.generated.ts`, read by the workaround of [Issue 2](./under-the-hood/swift-bridge.md#bugs-worked-around-in-frooky) in [`swiftBridgeWorkarounds.ts`](../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts)

There is no list of functions. The only other list of types that decides where a value is comes with the bridge, for the standard library (`RESILIENT_STDLIB_STRUCTS`). The [measurements](./swift-abi/README.md) checked the rules; frooky's agent tests keep checking them.

## ABI Matrix

What frooky's Swift hooks read where, with one row per kind of value. A row holds for every type of its kind, of the app or of a framework; the types in parentheses are examples.

- **Where:** as measured in the [type catalog](./swift-abi/README.md#measured-type-catalog) or [Apple's APIs](./swift-abi/README.md#measured-apples-apis).
- **frooky:** done, skipped (the hook is skipped with a warning), or open. At present every row is done; what isn't supported is in [Open Questions](#open-questions).

If you change how frooky handles a kind of value, update this table and the one of its tests below.

| Value                                                                               | Where (arm64)                                                                                                                                                                 | frooky                                                                                         |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Integers, `Bool`                                                                    | the next x register, a narrow one in its low bits, a `Bool` in bit 0                                                                                                          | done                                                                                           |
| Pointers (`Unsafe(Mutable)(Raw)Pointer`, `OpaquePointer`)                           | the next x register                                                                                                                                                           | done                                                                                           |
| `Float`, `Double`, `CGFloat`                                                        | the next s or d register, counted apart from the x registers                                                                                                                  | done                                                                                           |
| `String`, `Character`                                                               | the next two x registers                                                                                                                                                      | done                                                                                           |
| Class instance, Objective-C class (`__C.NSData`)                                    | the next x register, a reference                                                                                                                                              | done                                                                                           |
| `Optional` of a class instance or a pointer                                         | the next x register, 0 for `nil`                                                                                                                                              | done                                                                                           |
| `self` of a class's instance method                                                 | x20                                                                                                                                                                           | done, its `objectId`                                                                           |
| Return value of the types above                                                     | the registers of a first argument: x0, d0 or s0, x0 and x1                                                                                                                    | done                                                                                           |
| Arguments after x7 or d7                                                            | the stack from `sp`;<br>a struct can start in x7 and end on the stack                                                                                                         | done                                                                                           |
| Small struct, tuple (up to 4 parts)                                                 | split into its fields, integer fields in the same 8 bytes merged, each part in the next x or d register                                                                       | done                                                                                           |
| Struct of more than 4 parts                                                         | by address in the next x register;<br>returned at the address x8 held                                                                                                         | done                                                                                           |
| `Optional` of a number or of a struct of numbers                                    | the value in x registers, a `Double` too, then the tag (1 for `nil`): in the next x register, or in the value's last register if they share 8 bytes (`Int32?`: bits 32 to 39) | done                                                                                           |
| `Optional` of a `String`, `Data`, an enum, ...                                      | the value's registers, `nil` in bits the value doesn't use                                                                                                                    | done, `nil` by its bits (`String`, `Data`, arrays), otherwise by the value witnesses           |
| Enum without payload                                                                | the next x register, the case's index                                                                                                                                         | done, as the case's name                                                                       |
| Enum with payloads                                                                  | the largest payload's words as integers, then a tag register                                                                                                                  | done, as `{case: payload}`                                                                     |
| Struct or enum of a library, not `@frozen` (`Date`, `URL`, `SymmetricKeySize`)      | by address in the next x register;<br>returned at the address x8 held                                                                                                         | done, decoded as its bridged object, else by its fields or case                                |
| Generic struct of a library, `@frozen` (`Range<Int>`)                               | split into its fields, as a struct of the app                                                                                                                                 | done                                                                                           |
| `inout`                                                                             | its address in the next x register                                                                                                                                            | done, in `argsIn` and `argsOut`                                                                |
| `Array`, `Set`, `Dictionary`                                                        | the next x register, a reference to the storage                                                                                                                               | done;<br>`Array` and `Set` decoded as arrays, `Dictionary` as `{key: value}` up to `maxItems`  |
| Closure                                                                             | its function and its context, two x registers;<br>a block or C function one                                                                                                   | done, as its code address                                                                      |
| Struct imported from C (`CGPoint`, `NSRange`), C enum, option set or typed constant | like a C struct;<br>a C enum, option set or typed constant in the x or d/s register of its C type                                                                             | done                                                                                           |
| Generic parameter                                                                   | by address;<br>type metadata and witness tables after the arguments                                                                                                           | done                                                                                           |
| Existential `any P`                                                                 | by address (5 words);<br>of a class-only protocol: reference, witness table                                                                                                   | done                                                                                           |
| `self` of a struct or enum                                                          | after the arguments, split like them;<br>by address in x20                                                                                                                    | done (`frida-swift-bridge` probes or lowers `self` before trailing generic metadata)           |
| `throws`                                                                            | x21 = 0 on entry, the error on leave                                                                                                                                          | done: no return value if it threw;<br>the type of the error and its description in `exception` |
| `async`                                                                             | `AsyncContext` in x22;<br>completion via continuation, with the thrown error in x20                                                                                           | done (`Swift.Interceptor.attachAsync`)                                                         |
| arm64e (Apple's frameworks on a device)                                             | the same registers and layouts as arm64;<br>user apps run as arm64                                                                                                            | done, pointers stripped (`strip()`)                                                            |

The tests of each kind of value:

- **Agent tests** in `swiftHookManager.test.ts`, `swiftDecodingRules.test.ts` and `swiftDecoderResolver.test.ts`
- **Integration tests** in `tests/host/integration/ios/`, which check that the examples resolve and record one event of `passString`

| Value                                                                               | Tested by                                                                                                 |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Integers, `Bool`                                                                    | events of `passInt8`, `passInt16`, `passInt32`, `passInt64`, `passBool`                                   |
| Pointers (`Unsafe(Mutable)(Raw)Pointer`, `OpaquePointer`)                           | decoder unit tests                                                                                        |
| `Float`, `Double`, `CGFloat`                                                        | events of `passFloat`, `passDouble`, `Date.init(timeIntervalSinceNow:)`                                   |
| `String`, `Character`                                                               | events of `passString`, `Checksum.of(_:)`; decoder unit tests; integration (`passString`)                 |
| Class instance, Objective-C class (`__C.NSData`)                                    | event of `MastgBox.echo(_:)`; decoder unit tests (an Objective-C object)                                  |
| `Optional` of a class instance or a pointer                                         | event of `passOptionalBox`                                                                                |
| `self` of a class's instance method                                                 | event of `MastgBox.echo(_:)`                                                                              |
| Return value of the types above                                                     | the events above                                                                                          |
| Arguments after x7 or d7                                                            | events of `passNineInts`, `passNineDoubles`, `passSevenIntsAndPair`                                       |
| Small struct, tuple (up to 4 parts)                                                 | events of `passMixed`, `passPair32`, `passFlags`, `passLabeled`, `passTuple`                              |
| Struct of more than 4 parts                                                         | event of `passFiveInts`                                                                                   |
| `Optional` of a number or of a struct of numbers                                    | events of `passOptionalInt`, `passOptionalInt32`, `passOptionalDouble`, `passOptionalMixed`               |
| `Optional` of a `String`, `Data`, an enum, ...                                      | events of `passOptionalString`, `passOptionalData`, `passOptionalColor`                                   |
| Enum without payload                                                                | event of `passColor`; decoder unit tests                                                                  |
| Enum with payloads                                                                  | events of `passPayload`, `passOptionalColor`                                                              |
| Struct or enum of a library, not `@frozen` (`Date`, `URL`, `SymmetricKeySize`)      | events of `URL(string:)`, `Data.write(to:options:)`, `SymmetricKey(size:)`, `Calendar.date(byAdding:...)` |
| Generic struct of a library, `@frozen` (`Range<Int>`)                               | event of `Calendar.range(of:in:for:)`                                                                     |
| `inout`                                                                             | event of `passInoutIncrement`                                                                             |
| `Array`, `Set`, `Dictionary`                                                        | events of `passArray`, `passSet`, `passDictionary`, `passStringArray`                                     |
| Closure                                                                             | event of `passClosure`; decoder unit tests                                                                |
| Struct imported from C (`CGPoint`, `NSRange`), C enum, option set or typed constant | events of `Data.write(to:options:)`, `Data.base64EncodedString(options:)`                                 |
| Generic parameter                                                                   | events of `passGeneric`, `passHashable`, `passDataProtocol`, `HMAC.authenticationCode(for:using:)`        |
| Existential `any P`                                                                 | events of `passExistential`, `passClassExistential`                                                       |
| `self` of a struct or enum                                                          | events of `Data.write(to:options:)`, `Calendar.date(byAdding:...)`                                        |
| `throws`                                                                            | events of `passThrowing`, `Data.write(to:options:)`                                                       |
| `async`                                                                             | event of `passAsync`                                                                                      |
| arm64e (Apple's frameworks on a device)                                             | device probe ([`ios-device-arm64e.json`](./swift-abi/ios-device-arm64e.json))                             |

## Passed Directly or by Address

The layout of a type doesn't tell whether its values are passed in registers or by address: `SymmetricKeySize` (8 bytes, POD) is passed by address, `Data` (16 bytes) in two registers.

| Type                                                                             | Passed                                                                | How frooky knows                                                                                                                                            |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public struct or enum of a framework built for library evolution, as Apple's are | by address, unless it is `@frozen`                                    | [`frozenSwiftTypes.generated.ts`](../frooky/agent/src/ios/swift/frozenSwiftTypes.generated.ts), passed to `Swift.markFrozen()`                              |
| Imported from C (`__C.`, e.g. `CGPoint` or `NSDataWritingOptions`)               | by the C layout, also if the framework is built for library evolution | [`importedCTypes.generated.ts`](../frooky/agent/src/ios/native/decoders/framework/importedCTypes.generated.ts) for C enums, option sets and typed constants |

- **The table of `@frozen` types** is generated from the `.swiftinterface` files of the frameworks in the Xcode SDK, with the types they are nested in.
- **The table of C types** is generated from the SDK's C headers. It is needed because Apple's frameworks emit no Swift metadata for C enums, option sets and typed constants, unless a binary's Swift code happens to need it.
- **A developer generates both** with `uv run scripts/generate_ios_sdk_tables.py` on a Mac with the newest Xcode and commits them. No CI workflow does, see the [`update-swift-abi`](../.agents/skills/update-swift-abi/SKILL.md) skill.

### How a Value Is Split

`frida-swift-bridge` splits a value passed directly by the rule of Clang's `SwiftCallingConv.cpp`:

- **Integer parts** in the same 8-byte chunk are merged into one, the smallest aligned unit that covers them, e.g. two `Int32` into one x register.
- **Floating-point parts** are never merged.
- **More than 4 parts** after merging: the value is passed by address.

It takes a value's layout from the metadata of its type:

- size, alignment and extra inhabitants from the value witness table
- the fields from the field descriptor of its type descriptor
- generic metadata from `buildGenericMetadata` / `swift_getTypeByMangledNameInContext`

### Decoding a Type That Isn't Frozen

A struct or enum that isn't `@frozen` is passed by address whatever its fields are. Its metadata still describes its layout in the version of the library that is loaded: the offsets of its fields and the names of its cases, if the library was built with reflection metadata. frooky decodes such a value as the first of these that it can:

1. the Objective-C object it bridges to
2. an object of its fields, or the name of its case
3. its address

Its fields are private to the library and may differ between iOS versions.

## Open Questions

- **Types and signatures:** generic signatures with same-type `where` clauses (e.g. `where A.ParseOutput == Foundation.URL`), parameter packs (`repeat each T`), and noncopyable (`~Copyable`) types.
- **A Release build:** the optimizer can change the parameters of a function if it sees all of its callers.
- **A stripped build** (the target app `value-passing-release`) has no symbols of the app's own Swift methods: frooky finds no method of its structs, enums and classes, and warns that the module has no Swift symbols. Hooks of Apple's APIs and of Objective-C methods work as in a Debug build (`tests/host/integration/ios/test_stripped_app.py`).
- **An arm64e process binary** (system daemons): user apps on iOS run as arm64 against arm64e frameworks, measured in [`ios-device-arm64e.json`](./swift-abi/ios-device-arm64e.json).
