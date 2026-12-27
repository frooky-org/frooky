# Under the Hood: Workarounds for the Swift Bridge (iOS, Preview)

What `frida-swift-bridge` does wrong or doesn't have, and what frooky does instead. [Swift Hooks](./swift.md) describes how frooky uses the bridge, and [Swift Calling Convention](../swift-abi.md) the rules behind it.

> [!NOTE]
> **Optional reading.** You don't need this page to use frooky, to write hook files or to read the output: the pages of the [documentation index](../README.md) have all you need for that.

<!-- TOC -->

- [Bugs Worked Around in frooky](#bugs-worked-around-in-frooky)
- [Features Added in frooky](#features-added-in-frooky)
  - [Time Saved (iPhone, iOS 27.3)](#time-saved-iphone-ios-273)
- [Open Bugs](#open-bugs)
- [Possible Upstream Enhancements](#possible-upstream-enhancements)

<!-- /TOC -->

frooky uses `frida-swift-bridge` `4.0.0-preview.1`, and this page describes that version. What only the bridge can really solve has a workaround in [`swiftBridgeWorkarounds.ts`](../../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts), in the `Issue N` section of its number, with the cause and a proposal for a pull request. Once an upstream release has it, the section can be removed.

Some are bugs. In the others the bridge works as designed, but frooky needs more.

## Bugs Worked Around in frooky

| Issue                                    | In the bridge                                                       | What goes wrong                                                                                                                                                                                                                                                                                 | What frooky does                                                                                                                                                       |
| ---------------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1:** `Optional` isn't unwrapped        | `runtime/interceptor.ts`, `decodeBorrowedValue()`                   | Unlike `decodeReturn()` in `runtime/method.ts`, it leaves out `MetadataKind.Optional`. A POD optional arrives from `readEnum()` as `"none"` or `{ some: value }`, a non-POD one, e.g. `Optional<Foundation.URL>` or `Optional<Foundation.Data>`, as a `SwiftValueObject` of `Swift.Optional<T>` | `unwrapInterceptorValue()` unwraps both                                                                                                                                |
| **2:** Imported C types without metadata | `runtime/symbolication.ts`, `resolveObjCType()` / `resolveType()`   | `Swift.Interceptor.attach()` throws `could not resolve type: __C.<Name>` for C enums, option sets and typed constants of Apple's SDK                                                                                                                                                            | `attachWithImportedCFallback()` reads the registers itself, with the C types of `importedCTypes.generated.ts`: on arm64, for arguments passed in registers             |
| **4:** The signature of a function       | `runtime/interceptor.ts`, `parsedSignatureAt()`                     | It looks for the symbol at the address. `parseSwiftSignature()` rejects the one of the dispatch thunk of a class method (`...Tj`) and the names of issue 8: `attach()` throws `could not parse signature: <name>`. If the linker has folded functions into one, it takes the last signature     | `attachToMethod()` gives the address the symbol of the method while the bridge attaches. A thunk takes the arguments of its method in the same registers               |
| **8:** Names the parser can't read       | `runtime/type-expr.ts`, `parseTypeExpr()` / `parseSwiftSignature()` | Both return `null` for a name with a private type or with an extension inside a type. For some closures, `parseSwiftSignature()` returns more params than the method has                                                                                                                        | `parsedByBridge()` gives the parser a private name and an extension as one identifier each, puts them back in its result, and leaves out the modifiers of the closures |
| **9:** Fields that moved                 | `abi/class-metadata.ts`, `enumerateClassFields()`                   | It reads the field offsets in the Swift metadata, which are wrong if a superclass of Objective-C is larger than in the SDK that the class was built with                                                                                                                                        | `fieldsOfSwiftClass()` takes the offsets of the instance variables from the Objective-C runtime                                                                        |
| **10:** Values that become `null`        | `abi/instance.ts`, `readValue()`                                    | It returns `null` for every kind of metadata that it doesn't know, as if there were no value: a typed pointer arrives as `{ _rawValue: null }`, also as an argument, and a closure or a Core Foundation object in a field as `null`                                                             | `addressReaderOf()` reads the address                                                                                                                                  |
| **11:** The address of an `NSError`      | `abi/existential.ts`, `projectErrorExistential()`                   | An `NSError` in an `any Error` isn't boxed like an error of Swift. The bridge returns the address of memory that it allocated and keeps no reference to, so a garbage collection frees it                                                                                                       | `errorValueAt()` takes the address of the error itself                                                                                                                 |

More about some of them:

- **Issue 2, the cause:** the bridge only checks Objective-C classes (`So<len><name>C`), Objective-C protocols (`So<len><name>_p`) and `__swift5_types`, assuming that a C struct or enum under `__C` has a descriptor. Apple's SDK frameworks emit none for `NS_ENUM`, `NS_OPTIONS` and `NS_TYPED_ENUM`, e.g. `__C.NSDataWritingOptions`, `__C.NSDataBase64EncodingOptions`, `__C.NSURLRequestCachePolicy` and `__C.NSURLResourceKey`.
- **Issue 2, upstream** could try `So<len><name>V` / `O` manglings and expose a C-type registration hook.
- **Issue 4 matters on a device,** where some methods of Apple's frameworks have no symbol but that of the thunk, e.g. `Foundation.JSONEncoder.encode(_:)`.
- **Issue 8, examples:** a private type is `MyApp.(Token in _52A3...)`, an extension `(extension in Foundation):Swift.String.Comparator`. The closures are those that are `nonisolated(nonsending)`, return `sending T` or have a global actor (`@Swift.MainActor`). frooky parses every type and signature with this parser.
- **Issue 8, still not parsed** are parameter packs (`Pack{repeat A}`), a constrained extension inside an argument type and an opaque return type: frooky skips a method with one of them.
- **Issue 9, the cause:** if a superclass, e.g. `UIResponder`, has grown, the Objective-C runtime moves the fields of the class. It updates the offsets of its instance variables, but not those in the Swift metadata. On iOS 27.3, the fields of `SwiftUI.AppSceneDelegate` are 8 bytes further on a device than the metadata says, but not in the Simulator.
- **Issue 10, the cause:** `PRIMITIVE_READERS` has `UnsafeRawPointer`, `UnsafeMutableRawPointer` and `OpaquePointer`, but not `UnsafePointer<T>`, `UnsafeMutablePointer<T>` and `AutoreleasingUnsafeMutablePointer<T>`. These are structs with a `Builtin.RawPointer`. The kinds of a closure and a Core Foundation object are `Function` and `ForeignClass`.
- **Issue 10, what remains:** the bridge still reads the arguments of `async` and generic functions. frooky shows a typed pointer there as `"unknown address"`.
- **Issue 10, upstream** could read the first word of these three kinds, and throw for any other.

## Features Added in frooky

These are no bugs: the bridge works as designed, but frooky needs more.

| Issue                                            | In the bridge                                                                                    | What it does                                                                                                                                                                                          | What frooky does                                                                                                                                                                                                |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **3:** `Character` and `CGFloat` as plain values | `abi/instance.ts`, `PRIMITIVE_READERS`                                                           | It gives the fields of every struct that it has no reader for. These two have one field, so they arrive as `{ _str: string }` and `{ native: number }`                                                | `unwrapSwiftCharacter()` and `unwrapCGFloat()` take the value out of the field                                                                                                                                  |
| **5:** Skipping a call                           | `runtime/interceptor.ts`, `attach()` / `attachAsync()`                                           | It reads all arguments before it calls `onEnter`. A call that a `callerFilter` drops doesn't need them                                                                                                | `attachWithoutDroppedCalls()` wraps the bridge's listener, which doesn't get dropped calls                                                                                                                      |
| **6:** Less time per call                        | `runtime/interceptor.ts`, `materializeArgs()` / `materializeReturn()`                            | It reads any value in the same way, by the metadata of its type, in every call                                                                                                                        | `attachToPlainFunction()` gives functions that only take and return simple values, e.g. integers, `Double`, `String`, `Data` and arrays, a listener of frooky's own, which plans the registers and readers once |
| **7:** `async` results without a jailbreak       | `runtime/interceptor.ts`, `getCompletionTrampoline()`                                            | To see a call complete, it replaces the address where the caller continues by a trampoline that it writes at run time, which iOS only allows with a jailbreak                                         | `attachAsyncWithoutNewCode()` hooks the function where the caller continues, if `gum-graft` prepared it, and passes the registers to the bridge's own callback                                                  |
| **12:** Calling Swift without a jailbreak        | `runtime/calling-convention.ts`, `makeSwiftNativeFunction()`; `abi/instance.ts`, `planWrite()`   | `$call()`, `init()` and, for a `String` or an array, `writeValue()` write a trampoline at run time for every function they call. `writeValue()` doesn't support tuples, e.g. in a `Foundation.UUID`   | `withObjectOf()`, which converts a value to its Objective-C object, and `writeSwiftValue()` call functions of `libswiftCore` with a `NativeFunction`, which needs no trampoline                                 |
| **13:** An object for every struct               | `abi/instance.ts`, `embedsManagedReference()`; `runtime/interceptor.ts`, `decodeBorrowedValue()` | It copies a struct into JavaScript if it can copy all of it, e.g. one whose fields are only `String`s and primitives (`Foundation.URLQueryItem` of Swift 6)                                           | `withReconstructedSwiftStruct()` builds the struct again from its fields, as frooky needs its methods to convert it to its Objective-C object                                                                   |
| **14:** A limit for `$container()`               | `abi/container.ts`                                                                               | It reads every element of an array, `Set` or `Dictionary`, though a hook records only `maxItems`. The thread that calls a function with a buffer of a million bytes (`[UInt8]`) waits for all of them | `SwiftArray` and `SwiftHashTable` read the elements on demand                                                                                                                                                   |
| **15:** One `this` for an `async` call           | `runtime/interceptor.ts`, `attachAsync()`                                                        | `onComplete` gets a new `this`, unlike `onLeave` of `attach()`                                                                                                                                        | `attachAsyncWithOneContext()` keeps a call's state under its async context, which `onEnter` gets as its second argument and `onComplete` finds in `this.context.x22`                                            |
| **16:** `isSwiftObject()` for any value          | `runtime/method.ts`                                                                              | Its parameter has the type `CallResult`, as it is meant for the result of a call                                                                                                                      | `isSwiftBridgeObject()` takes `unknown`, the type of the values that a hook gets                                                                                                                                |
| **17:** A weak reference in one field            | `abi/instance.ts`, `readField()`                                                                 | It reads one, but `frida-swift-bridge/abi` only exports `readObject()`, which reads all fields of an object                                                                                           | `weakValueAt()` does the same for one field                                                                                                                                                                     |

More about some of them:

- **Issue 5, upstream** could add an option that is asked before the arguments are read.
- **Issue 6, what stays with the bridge:** functions with a generic type or parameter, `async`, typed throws or stack arguments.
- **Issue 7, a caller that isn't prepared:** if `gum-graft` didn't prepare the function where the caller continues, the call is recorded without its result. Its address is in the call's `AsyncContext` (`ResumeParent`).
- **Issues 12 and 13** are both behind `withBridgedObject()`, with which the decoders get the Objective-C object of a value, e.g. of a `URL`.

### Time Saved (iPhone, iOS 27.3)

| Issue | Call                                                        | Bridge (µs) | frooky (µs) |     Gain |
| ----- | ----------------------------------------------------------- | ----------: | ----------: | -------: |
| 5     | A dropped call of a function with a `String`                |        24.8 |         0.2 | **131×** |
| 6     | A function that takes and returns an `Int`                  |        34.0 |         1.6 |  **22×** |
| 6     | A function that takes and returns a `Data`                  |        53.9 |         4.1 |  **13×** |
| 14    | The first 50 elements of an array of 1000 bytes (`[UInt8]`) |      7700.0 |        15.5 | **500×** |

Medians of 7 rounds in a loop, with QuickJS. `swiftBridgeWorkarounds.ts` has more of them, also of the iOS Simulator.

## Open Bugs

frooky's hooks don't run into these yet:

- **`PRIMITIVE_READERS["Swift.Bool"]` reads the full byte (`abi/instance.ts`):** it uses `p.readU8() !== 0` instead of `(p.readU8() & 1) !== 0`, but in `swiftcc`, an `i1` only defines bit 0. The events of `passBool` are right.
- **`Swift.markFrozen()` is ignored for enums (`runtime/calling-convention.ts`, `isResilientNominal()`):** for `ContextDescriptorKind.Enum`, it returns `exportsOwnEnumCase(...)` before it checks `frozenTypes.has(fullName)`. frooky marks the `@frozen` enums of `frozenSwiftTypes.generated.ts` too (`seedFrozenSdkTypes()` in `swiftRuntimeTypes.ts`), but the bridge decides by whether an enum exports its case tags.
- **Unbound (`0x0`) indirect type descriptors (`image/sections.ts`, `resolveTypeMetadataRecord()`):**
  - For an `INDIRECT_TYPE_DESCRIPTOR` of a weak-linked symbol that isn't bound, `direct.readPointer().strip()` returns Frida's `NULL` (`ptr("0x0")`) instead of JS `null`. So `enumerateTypeRecords()` yields it, and a reader of the descriptor faults.
  - frooky only reads the types of modules that load later this way. If that faults, it catches the error and keeps the types that it read before (`entriesInModule()` in `swiftRuntimeTypes.ts`).

## Possible Upstream Enhancements

No bugs either. frooky builds these on the public interfaces of the bridge and of Frida, so they are part of its own code, and an upstream change could make this code simpler.

**`@frozen` types of Apple's SDKs** (`runtime/calling-convention.ts`, `isResilientNominal()`):

- A binary doesn't record which public structs of a library are `@frozen`. So the bridge assumes that these structs of a library-evolution module are passed by address:
  - a generic public struct
  - a struct whose members are all `@inlinable`, e.g. `Combine.AnyPublisher`, as it has no exported symbols for `probeValueConvention()` to disassemble
- `Swift.markFrozen()` is the API to tell it. frooky calls it for every type of `frozenSwiftTypes.generated.ts` (`seedFrozenSdkTypes()` in `swiftRuntimeTypes.ts`).
- Upstream could ship such a list of the SDK, as it does for the standard library (`RESILIENT_STDLIB_STRUCTS`), or probe generic instantiations.

**Methods without exports** (`runtime/method.ts` and `runtime/symbol-index.ts`, `enumerateMethods()`):

- The member index reads a module's exports and, of its symbol table, only the initializers (`fC`/`fc`), because the whole table of a framework costs megabytes. So it misses the `internal` and `private` methods of an app, which only its symbol table (`LC_SYMTAB`) lists.
- Reading the symbol table of the main executable, which is small, would replace `findTypeMethods()` in `swiftMethodSymbols.ts`.

**More of `/abi`** (`abi.ts`):

- `frida-swift-bridge/abi` doesn't export `loweredScalars`, `ArgumentAllocator`, `placeResultScalars` or `floatClass`. The workarounds of Issues 2 and 6 have them again (`loweredScalarsOf()`, `floatClassOf()`).
- `readString()` has no byte limit.

**Names of types in an extension** (`abi/context-descriptor.ts`, `computeFullTypeName()`):

- It returns `null` when `extendedTypeName(ctx)` can't resolve the extended type. A type's facade then falls back to the name in its metadata (`$type.name`).
- frooky has only the descriptor at that point, so it doesn't find such a type (see [Under the Hood: Swift Hooks](./swift.md#resolve-the-type)).

**Thrown errors** (`describeThrownError()` in `hook/swiftHook.ts`):

- The bridge gives every Objective-C object as a bare pointer, to be wrapped in `ObjC.Object`, also a thrown error.
- frooky describes the error as the `NSError` it bridges to.
