# Under the Hood: Swift Hooks (iOS, Preview)

How frooky hooks methods of Swift classes, structs and enums (`swiftType:` collections) on iOS.

- What all hook kinds share: [Under the Hood](./README.md), [Decoders](./decoders.md), [Events](./events.md) and [Scripts and Runtimes](./runtime.md)
- How to write Swift hooks, and why they are a preview: [Swift Hook Declaration](../swift-hook-declaration.md)

> [!NOTE]
> **Optional reading.** You don't need this page to use frooky, to write hook files or to read the output: the pages of the [documentation index](../README.md) have all you need for that.

<!-- TOC -->

- [Overview](#overview)
- [Life of a Hook](#life-of-a-hook)
  - [Load the Swift Bridge](#load-the-swift-bridge)
  - [Resolve the Type](#resolve-the-type)
  - [Resolve the Method](#resolve-the-method)
    - [Symbols of a Module](#symbols-of-a-module)
    - [Match the Declaration](#match-the-declaration)
    - [Initializers of Classes](#initializers-of-classes)
    - [Inherited Methods](#inherited-methods)
  - [Install the Hook](#install-the-hook)
  - [Timing](#timing)
- [Filters](#filters)
- [Decoders](#decoders)
  - [Values and Bridging](#values-and-bridging)
- [Capture](#capture)
- [Stack Traces](#stack-traces)
- [Caching](#caching)

<!-- /TOC -->

## Overview

`SwiftHookManager` resolves and installs Swift hooks. A Swift hook declaration names a type, by its name or a pattern, and a method, by its name, its name with argument labels, or its mangled symbol. It installs one hook per method (overload) it resolves to.

Swift has no runtime like Objective-C's that names methods and their types, and no type encodings. So frooky finds types and methods in the metadata and symbol tables of the loaded modules. The v4 preview of [frida-swift-bridge](https://github.com/frida/frida-swift-bridge) lowers the Swift calling convention and reads runtime values:

| Step      | Question                                   | Where frooky gets it from                                                                                                            |
| --------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| Locate    | Where is the type, where is the method?    | the types of the loaded modules (`swiftTypes()` of the bridge, or `__swift5_types`), and the module's symbols and exported functions |
| Signature | What are its argument and return types?    | the method's demangled symbol (`Swift.demangle`), e.g. `MyApp.Api.login(user: Swift.String) throws -> Swift.Bool`                    |
| ABI       | Which register or memory holds each value? | `Swift.Interceptor.attach` / `attachAsync` (via `attachSwiftHook()`), plus the generated SDK tables for `@frozen` and C              |
| Decode    | What is the value?                         | frooky's Swift decoders, formatting the bridge's values and Objective-C bridged structs into bounded NDJSON                          |

frooky multiplexes every hook on the same method address through one listener (`FunctionListeners`) wrapping `attachSwiftHook()`.

**Sources:**

- [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts)
- [`swiftHookKind.ts`](../../frooky/agent/src/ios/swift/swiftHookKind.ts), [`inputSwiftHookCollection.ts`](../../frooky/agent/src/shared/input/inputSwiftHookCollection.ts)
- [`swiftBridgeWorkarounds.ts`](../../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts)

## Life of a Hook

```mermaid
flowchart LR
    decl(( )) -->|"type name<br/>or pattern"| idx["types of the<br/>loaded modules"]
    idx -->|match| found(["found"])
    idx -->|no match| wait(["waiting"])
    wait -->|"a module loads<br/>that has it"| found
    found --> m["methods: by mangled symbol,<br/>or module symbols & exports"]
    m --> sig["parse the demangled symbol,<br/>match name and labels"]
    sig --> att["attachSwiftHook():<br/>Swift.Interceptor.attach / attachAsync,<br/>or registers for plain values"]
    att -->|supported| hooks(["one hook per method"])
    att -->|unsupported| skip(["skipped, warning"])
    m -->|none| nf(["not found"])
```

### Load the Swift Bridge

The iOS agent checks `Swift.available` only when a hook file has Swift hooks (`ensureSwiftAvailable()`). If the Swift runtime is unavailable in the process, every Swift declaration is `not found` with a warning.

What only `frida-swift-bridge` can really solve has a workaround in [`swiftBridgeWorkarounds.ts`](../../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts), until upstream has it. [Workarounds for the Swift Bridge](./swift-bridge.md) describes each issue: what the bridge does, and what frooky does instead.

[Bugs of the preview](./swift-bridge.md#bugs-worked-around-in-frooky):

| Issue | What frooky works around                                       | Function                        |
| ----- | -------------------------------------------------------------- | ------------------------------- |
| 1     | `Optional` values that the bridge doesn't unwrap               | `unwrapInterceptorValue()`      |
| 2     | Imported C types (`__C.*`) that have no metadata               | `attachWithImportedCFallback()` |
| 4     | The signature of a function, which it looks up by its address  | `attachToMethod()`              |
| 8     | Names of private types, extensions and some closures           | `parsedByBridge()`              |
| 9     | Fields of a class that the Objective-C runtime has moved       | `fieldsOfSwiftClass()`          |
| 10    | Typed pointers, closures and Core Foundation objects as `null` | `addressReaderOf()`             |
| 11    | The value of an `NSError`, whose address is freed              | `errorValueAt()`                |

[What frooky needs in addition](./swift-bridge.md#features-added-in-frooky), where the bridge works as designed:

| Issue  | What frooky adds                                                          | Function                                    |
| ------ | ------------------------------------------------------------------------- | ------------------------------------------- |
| 3      | `Character` and `CGFloat` as plain values                                 | `unwrapSwiftCharacter()`, `unwrapCGFloat()` |
| 5      | Dropping a call before its arguments are read, see [Filters](#filters)    | `attachWithoutDroppedCalls()`               |
| 6      | A listener that takes less time per call, for simple values               | `attachToPlainFunction()`                   |
| 7      | The result of an `async` call without a jailbreak                         | `attachAsyncWithoutNewCode()`               |
| 12, 13 | The Objective-C object of a value, e.g. a `URL`, without new machine code | `withBridgedObject()`                       |
| 14     | Only the first `maxItems` elements of a collection                        | `SwiftArray`, `SwiftHashTable`              |
| 15     | The state of an `async` call from enter to completion                     | `attachAsyncWithOneContext()`               |
| 16     | A check of any value for an object of the bridge                          | `isSwiftBridgeObject()`                     |
| 17     | A weak reference in one field                                             | `weakValueAt()`                             |

The rest is frooky's own code, built on the public interfaces of the bridge ([Possible Upstream Enhancements](./swift-bridge.md#possible-upstream-enhancements)):

- **`@frozen` SDK types:** `seedFrozenSdkTypes()` calls `Swift.markFrozen()` for the types of the generated [`frozenSwiftTypes.generated.ts`](../../frooky/agent/src/ios/swift/frozenSwiftTypes.generated.ts). Otherwise the bridge treats some `@frozen` structs of Apple's frameworks as resilient, i.e. passed by address.
- **Thrown errors:** an error is described as the `NSError` it bridges to (`describeThrownError()` in `hook/swiftHook.ts`). It is in `x21` or, for an `async` method, in `x20`.
- **Methods without exports:** `findTypeMethods()` finds an app's `internal` and `private` methods in its symbol table (`LC_SYMTAB`), which the bridge's member index doesn't read.

**Sources:**

- [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts) (`ensureSwiftAvailable()`)
- [`swiftBridgeWorkarounds.ts`](../../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts)
- [`swiftHook.ts`](../../frooky/agent/src/ios/swift/hook/swiftHook.ts) (`attachSwiftHook()`), [`swiftBridging.ts`](../../frooky/agent/src/ios/swift/decoders/helpers/swiftBridging.ts), [`swiftRuntimeTypes.ts`](../../frooky/agent/src/ios/swift/swiftRuntimeTypes.ts) (`seedFrozenSdkTypes()`)

### Resolve the Type

`SwiftHookManager.resolveHooks()` groups the declarations by their type and looks each one up once (`findSwiftTypes()`). How it reads the types depends on when their module loads:

| Modules                               | Read with                                                                                                                 | Why                                                                                                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Loaded when the hook file is resolved | The bridge's `findType(name)` for a full name, or else its `swiftTypes(filter)`, which ask Frida's `ApiResolver("swift")` | The resolver finds the types of all modules by a name with wildcards                                                                                   |
| Loaded later                          | Their `__swift5_types` and `__swift5_types2` sections, once per module (`entriesInModule()`), cached until it unloads     | The bridge creates a new `ApiResolver` when the number of modules has changed, which would index every module of the process again on each module load |

The names of the types are then compared with the declared one:

- **By its full name,** e.g. `CryptoKit.Insecure.MD5`, only this type is found. The bridge remembers it, and needs it again to hook its methods.
- **By a shorter name,** e.g. `Insecure.MD5` or `MD5` (`typeNameSuffixes()`), all classes, structs and enums are found that have it, in every module.
- **By pattern:** a pattern, e.g. `MyApp.*ViewModel`, is matched against all these names of every type.
- **The resolver's filter is wider than the declared name** (`resolverFilterFor()`), as the resolver writes a type that a module adds to a type of another module as `(extension in M):Outer<A>.Inner`.
- **Private types and types in an extension:** the name of a private type has the types around it, but not that it is private. A type in an extension is named after the extended type. If the bridge can't tell which type that is, the type has no name, and frooky doesn't find it. Several types can have one name this way: frooky skips a method with such a type (`ambiguousTypeOf()`).

The lookup goes through `lookUpTypes()`, as for [Objective-C classes](./objc.md#resolve-the-class), which looks the type up right away and, if needed, again whenever a module loads (see [iOS](./README.md#ios-no-targetready)):

- **A type name** that matches no type logs a warning, and its declarations are `waiting` until a module load brings a type of that name. The lookup then searches the types of the newly loaded modules only.
- **A pattern** keeps matching for the rest of the session: on each module load, against the types of the newly loaded modules only. The hooks of later matches are installed and added to the same declaration (`LaterHooks`). A removed declaration stops looking (`wanted()`, `onRemoved()`).
- **A type name that was found** stops the lookup: it doesn't listen to module loads any more.

**Sources:**

- [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts) (`resolveHooks()`)
- [`typeLookup.ts`](../../frooky/agent/src/ios/typeLookup.ts) (`lookUpTypes()`), [`loadedClasses.ts`](../../frooky/agent/src/ios/loadedClasses.ts) (`onLoaded()`)
- [`swiftRuntimeTypes.ts`](../../frooky/agent/src/ios/swift/swiftRuntimeTypes.ts) (`findSwiftTypes()`, `entriesInModule()`, `resolverFilterFor()`, `typeNameSuffixes()`)

### Resolve the Method

For each type found, `candidateMethods()` lists the methods a declaration can match, each with its demangled symbol and address:

| Declared method                                 | Candidates                                                                                                                                                                               |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A mangled symbol, e.g. `$s5MyApp3ApiC5loginyyF` | that one method (`findMethodBySymbol()`), from the type's module, else from the exports of all modules and the symbols of the app, e.g. for a method of an extension in another module   |
| A name or pattern                               | every symbol and export of the type's module that demangles to `<type>.<method>(...) -> ...` (`findTypeMethods()`), covering classes (including `final` and `static`), structs and enums |

#### Symbols of a Module

- **Two sources:** the module's symbol table (`enumerateSymbols()`), without undefined (`0x0`) entries, then its exported functions (`enumerateExports()`) that aren't listed yet. A framework's public methods are exported even when its symbol table doesn't list them, e.g. those of Apple's frameworks in the dyld shared cache. An app binary keeps its internal methods in `LC_SYMTAB`.
- **Filtered before they are demangled:** Foundation alone has over 100,000 symbols. frooky only demangles those with the subwords of the names of the type and its outer types, or with standard-library `S` substitutions. It looks for subwords and not for whole names, as a mangled name can refer to a word that it has already spelled instead of repeating it.
- **Searched once per word:** searching all these names takes several milliseconds, so the symbols found for a word are kept for the next types (`candidateSymbols()`). A pattern such as `Foundation.URL*` searches once for `URL`, and then finds the methods of `URL.Template.Value` among the results.
- **Kept while hook files are resolved:** hook files that are resolved at the same time share these caches (`retainSymbolCaches()`). They are cleared once the last one is done (`releaseSymbolCaches()`), and after a module load that brought a type a hook looks for (`clearSymbolCaches()`), so the symbol tables of large frameworks aren't kept.

#### Match the Declaration

The bridge's parser (`parseSwiftSignature()`, behind `parseSwiftMethodSignature()`) splits the demangled symbol of each candidate into the method's name, argument labels, argument types, return type, and whether it is `async` or `throws`. Ownership modifiers such as `__shared`, `borrowing`, `consuming`, `sending` and `isolated` are dropped, `inout` stays. A symbol frooky can't parse is skipped with a warning if its name matches.

| Declared (`matchesSwiftMethodDeclaration()`) | Matches                                                         |
| -------------------------------------------- | --------------------------------------------------------------- |
| `login`                                      | every overload                                                  |
| `login(user:password:)`                      | only the one with these labels, `_` being an unlabeled argument |
| `log*`                                       | every method whose name fits, as `*` matches any characters     |

- **With `params`,** there must be one per argument (without `self`), and each declared type must be the one of the symbol, else the method is skipped with a warning.
- **Without `params`,** the parameters are built from the signature: the argument types (without `inout`), the argument labels as names, `inout` arguments as `direction: inout` and the rest as `in`, each with the decoder settings of the declaration.
- **Type names are parsed by the bridge too** (`parseTypeExpr()`, behind `parseSwiftType()`), each once. `matchesSwiftType()` compares the declared type of a param with the one of the symbol as parsed types. The decoders ask the same parsed type for the type inside an Optional, the elements of a tuple, and the name of a collection without its sugar.
- **frooky adds what a symbol doesn't say:** a type without its module, the names of Apple's documentation for imported C types, and `TimeInterval`.

If no method matches, frooky warns, and the declaration is `not found`. If the type's module has no Swift symbols, e.g. an app built for release, the warning says so (`strippedReason()`): the methods of its structs, enums and classes have no symbols.

#### Initializers of Classes

A hook on an initializer of a class attaches to both `init` and `__allocating_init` if both exist:

- **Callers use either one:** in a release build, they call `init` directly after allocating. Unoptimized callers and those that go through the vtable call `__allocating_init`, which may inline `init`.
- **Each construction is recorded once:** if `__allocating_init` calls `init`, frooky suppresses the inner call. The `objectId` of the event is that of the returned instance.

#### Inherited Methods

If the class that the hook file names doesn't have the method itself, `resolveMethodHooks()` looks for it in its Swift superclasses, the nearest first. The hook is then on the method of the superclass, so it checks on every call whether `self` (`x20`) is an instance of the named class or of a subclass (`isInstanceOf()`), and drops all other calls, which are counted as filtered.

frooky doesn't do this for patterns, mangled symbols and initializers. For an inherited static method, it only warns, see [Inherited Methods](../swift-hook-declaration.md#inherited-methods).

**Sources:**

- [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts) (`candidateMethods()`, `resolveMethods()`, `resolveMethodHooks()`, `strippedReason()`)
- [`swiftMethodSymbols.ts`](../../frooky/agent/src/ios/swift/swiftMethodSymbols.ts) (`findMethodBySymbol()`, `findTypeMethods()`, `hasSwiftSymbols()`, `releaseSymbolCaches()`)
- [`swiftMethodDeclaration.ts`](../../frooky/agent/src/ios/swift/swiftMethodDeclaration.ts) (`parseSwiftMethodSignature()`, `matchesSwiftMethodDeclaration()`)
- [`swiftTypeNames.ts`](../../frooky/agent/src/ios/swift/swiftTypeNames.ts) (`parseSwiftType()`, `matchesSwiftType()`)

### Install the Hook

`installHooks()` installs each hook (`install()`):

1. It resolves the decoders of the parameters and the return value once (see [Decoders](#decoders)).
2. It creates the hook's `NativeCallerFilter` if it has a `callerFilter`.
3. It builds the hook's `enter` and `leave` callbacks (`createCallbacks()`).
4. It adds the hook to the `FunctionListeners` multiplexer at the method's address, which attaches once per address via `attachSwiftHook()`. The linker can fold methods of the same machine code into one: a hook is skipped if its method takes or returns other values than those that are already hooked at its address.

`attachSwiftHook()` picks the listener by the method:

| Method                                                                                                                                             | Listener                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Only takes and returns values that frooky reads itself, e.g. integers, `Bool`, `Double`, `Float`, `String`, `Data`, arrays, and optionals of these | frooky's own, which reads the registers itself. It takes much less time per call than the one of the bridge (Issue 6 of the [added features](./swift-bridge.md#features-added-in-frooky)) |
| Any other synchronous method                                                                                                                       | `Swift.Interceptor.attach`                                                                                                                                                                |
| `async`                                                                                                                                            | `Swift.Interceptor.attachAsync`                                                                                                                                                           |
| Has `__C.*` types without metadata, which the bridge can't resolve                                                                                 | The fallback for imported C types (Issue 2 of the [bugs](./swift-bridge.md#bugs-worked-around-in-frooky))                                                                                 |

If the bridge can't lower the method's signature, `installHooks()` logs a warning and skips that hook.

A hook is described by its type, method and argument labels in logs and the hook statistics, e.g. `MyApp.Api.login(user:password:)`.

**Unhooking** removes the hook from the listener, and the last hook of a method detaches it. If `Process.codeSigningPolicy` is `required`, as on an iPhone without a jailbreak, frooky keeps that last listener, as detaching it can crash the app, see [Keeping Hooks Current](./README.md#keeping-hooks-current).

**Swift hooks are never swizzled:** Swift methods have no `Method` to swizzle, and a class's vtable isn't changed. On an iPhone without a jailbreak, frooky [swizzles](./objc.md#swizzling) an Objective-C method of iOS instead. A Swift hook therefore needs an app prepared with `gum-graft`, and a hook of one of Apple's Swift methods only records the calls from the app's own binaries, see [Missing Events](../ios.md#missing-events).

**Source:**

- [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts) (`install()`, `createCallbacks()`)
- [`swiftHook.ts`](../../frooky/agent/src/ios/swift/hook/swiftHook.ts) (`attachSwiftHook()`)

### Timing

Swift hooks are installed as [iOS: No `targetReady`](./README.md#ios-no-targetready) describes. For a type, that means:

- **Its module is loaded when the hook file loads:** it is hooked right away, before `loadFrookyConfigs` returns, i.e. before a spawned app is resumed. That covers the types of the app's main executable and of the frameworks it links.
- **Its module loads later:** it is hooked once its classes are registered, see [iOS](./README.md#ios-no-targetready). What the module does while it loads, e.g. in its initializers, is missed.

## Filters

A Swift hook's `callerFilter` matches the module of the **direct caller** by the call's return address, with the same `NativeCallerFilter` and address ranges as a native hook (see [Native Hooks: Caller Filters](./native.md#caller-filters)). What differs:

- **It runs in JavaScript:** Swift hooks attach through `Swift.Interceptor` rather than raw `Interceptor`, so `FunctionListeners` can't use the filter in native code.
- **It runs before the arguments are read:** the bridge reads the arguments of a call before it calls the hook, which takes most of a call's time. So frooky wraps the listener. If the filters of all hooks on the method drop a call (`dropsCall()`), the bridge doesn't see it.
- **Each hook checks its own filter again** if any hook on the method wants the call: at the start of `enter`, before the re-entry guard, stack walk and decoder pass.

`argFilter` and `returnFilter` work as for every hook kind, see [Argument and Return Filters](./README.md#argument-and-return-filters). There are no blocked Swift methods.

## Decoders

Swift hooks share [the way to a decoder](./decoders.md) with all other hooks. This section is about what `SwiftDecoderResolver` adds:

- **The type of a value** is the one in the symbol. A type of the standard library can be declared without its module, e.g. `Int64` for `Swift.Int64` (`qualifySwiftType()`).
- **The type at runtime:** a value in `Any`, a protocol or a generic parameter says its type at runtime (`typeOfValue()`), and the event names it. If the bridge has only read a number, its type is a guess that chooses the decoder and isn't shown.
- **The class of an instance** is read for every value (`typeOfInstance()`), as an instance can be of a subclass of the declared class. `hasClass()` first checks that it is an object.
- **An instance is an object of Objective-C too,** so its text comes from `-description`, which gives its `description` or `debugDescription` in Swift, if `hasOwnDescription()` finds one (see [Objects](./objc.md#objects)). Otherwise it is shown by its stored fields.
- **A field that doesn't keep its object alive** (`unowned(unsafe)`, `Unmanaged<T>`) is only followed if `isObject()` finds that the object still exists.
- **`ruleFor()`** says once per type how a value without an entry in `swiftRegistry.ts` is shown: a number, a struct or a class by its fields, an enum by its case, or only its address. `metadataOfType()` gives the metadata of the type, which has the fields of a struct or a class and the cases of an enum.
- **An Objective-C object** is read as in an [Objective-C hook](./objc.md#objects). An object can have fields of both languages, and each reads its own (`swiftFieldsOf()`).

**Sources:**

- [`swiftDecoderResolver.ts`](../../frooky/agent/src/ios/swift/decoders/framework/swiftDecoderResolver.ts)
- [`swiftRegistry.ts`](../../frooky/agent/src/ios/swift/decoders/framework/swiftRegistry.ts), [`swiftValues.ts`](../../frooky/agent/src/ios/swift/decoders/helpers/swiftValues.ts) (how the values are read), [`swiftDecodingRules.ts`](../../frooky/agent/src/ios/swift/decoders/framework/swiftDecodingRules.ts) (`ruleFor()`)
- [`swiftValueTypes.ts`](../../frooky/agent/src/ios/swift/decoders/helpers/swiftValueTypes.ts) (`metadataOfType()`, `storedFieldsOf()`), [`swiftMetadata.ts`](../../frooky/agent/src/ios/swift/decoders/helpers/swiftMetadata.ts)

### Values and Bridging

`Swift.Interceptor` gives arguments and return values as one of these:

- JS primitives, or `Int64`/`UInt64`
- plain snapshots of the fields, the enum case or the tuple
- borrowed `SwiftObject` facades: `SwiftClassObject` for class instances, `SwiftValueObject` for non-POD value types and `inout` storage

For `Data`, arrays and `Optional`s of plain values, [`swiftMemoryReaders.ts`](../../frooky/agent/src/ios/swift/decoders/helpers/swiftMemoryReaders.ts) reads the memory of the value itself, also if the value comes from the bridge. That is faster than calling Swift functions for each value. An array stops at `maxItems`, while `$container()` reads all elements first.

These values are shown as:

| Value                                                  | Output                                                                                                                                                                                                                        |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Int`, `Int64`, `UInt`, `UInt64`, `Int128`             | a number, or a decimal string beyond 2^53 (`exactInteger()`)                                                                                                                                                                  |
| Narrow integers, `Float`, `Double`, `CGFloat`          | a number (`CGFloat`'s `native` field unwrapped)                                                                                                                                                                               |
| `Bool`                                                 | `true` or `false`                                                                                                                                                                                                             |
| `String`, `Character`                                  | the string, up to `maxLength` characters                                                                                                                                                                                      |
| `Foundation.Date`                                      | ISO 8601 from `_time` + `978307200` seconds                                                                                                                                                                                   |
| `Foundation.Data`                                      | printable UTF-8 text or hex (`byteFormat`), up to `maxLength` bytes, read from its storage (`SwiftData`)                                                                                                                      |
| `Array`, `ContiguousArray`                             | elements read from the array's storage, up to `maxItems` and `maxDepth` (`SwiftArray`); Cocoa-backed storage decoded via the Objective-C decoders                                                                             |
| `Set`, `Dictionary`                                    | elements or `{key: value}` entries, up to `maxItems` and `maxDepth`; Cocoa-backed storage decoded via the Objective-C decoders                                                                                                |
| Bridged Apple types (`URL`, `UUID`, `URLRequest`, ...) | the text of the Objective-C object that they bridge to (`withBridgedObject()`), which is released afterwards. A type of the app isn't bridged, as this would run its code                                                     |
| Structs, tuples, enums, `Optional`s                    | structs as field objects, each field read at its own address by its own type, labeled tuples as objects and unlabeled tuples as arrays, enums as case name or `{case: payload}`, `Optional`s as `null` or the unwrapped value |
| Existentials (`any P`) and generic values (`T`)        | the value by its type at runtime, also inside another value (`AnyValue`)                                                                                                                                                      |
| Objective-C classes and typed constants (`__C.`)       | Objective-C objects [by their class](./objc.md#objects), C integers/floats by their underlying C type (`importedCTypes.generated.ts`)                                                                                         |
| Swift class instances                                  | their `description` or their fields, else their class and address (`null` for `nil`)                                                                                                                                          |
| C pointers                                             | the address as `0x...`; `null` for `nil`                                                                                                                                                                                      |
| Core Foundation objects, e.g. `__C.SecKeyRef`          | Objective-C objects [by their class](./objc.md#objects), or as a certificate                                                                                                                                                  |
| Closures                                               | the address of the code as `0x...`                                                                                                                                                                                            |

**Sources:**

- [`swiftMemoryReaders.ts`](../../frooky/agent/src/ios/swift/decoders/helpers/swiftMemoryReaders.ts) (`valueAt()`, `AnyValue`, `SwiftData`)
- [`swiftBridgeWorkarounds.ts`](../../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts) (`withBridgedObject()`, `SwiftArray`, `SwiftHashTable`), [`swiftBridging.ts`](../../frooky/agent/src/ios/swift/decoders/helpers/swiftBridging.ts) (`typeBridgesToObjc()`)
- [`frozenSwiftTypes.generated.ts`](../../frooky/agent/src/ios/swift/frozenSwiftTypes.generated.ts), [`importedCTypes.generated.ts`](../../frooky/agent/src/ios/native/decoders/framework/importedCTypes.generated.ts) (generated, see the `update-swift-abi` skill)

## Capture

A recorded call of a Swift hook goes through the [common steps](./events.md#capture-an-event), in the callbacks of `createCallbacks()`:

1. **On enter:**
   1. The `callerFilter` (see [Filters](#filters)), then the re-entry guard (`enterHookCode()`).
   2. `self` of a class's instance method is read from `x20` for the event's `objectId` (its address).
   3. The `in` and `inout` arguments passed by `Swift.Interceptor` are decoded and checked against their `argFilter`. An `inout` argument arrives as a borrowed `SwiftValueObject` that points at the caller's storage. It is kept on the call state, so `leave` can read the value after the method has changed it.
   4. The stack trace is built if the hook needs one.
2. **The original runs** and returns. An `async` method continues in its caller instead, which `Swift.Interceptor.attachAsync` or, without a jailbreak, `attachAsyncWithoutNewCode()` observes. The call is found again by the `AsyncContext` pointer in `x22`.
3. **On leave:**
   - **If the method threw** (`thrown !== undefined`), the event has no `returnValue`. The thrown error (in `x21`, or in `x20` for an `async` method) becomes its `exception` field in `describeThrown()`. The `type` is the Swift type of the error, or the domain of an `NSError` of Objective-C, and the `value` its description. For a typed throw (`throws(E)`), the bridge gives the value itself.
   - **Otherwise** the return value is decoded first and checked against the `returnFilter`, then any `out` and `inout` arguments from their live storage.
4. **Event:** a `SwiftHookEvent` with these fields:
   - `swiftType`: with the type arguments of the call for a generic type
   - `swiftKind`, `method` (with its argument labels) and `methodType` (`static` or `instance`)
   - `symbol`: the mangled symbol in the binary, if known, to declare the hook by

A synchronous method without a return value, without `throws` and without `out` or `inout` arguments records its event on enter. Its leave callback only ends the call for the [same-hook delegation](./events.md#capture-an-event).

**Sources:**

- [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts) (`createCallbacks()`, `leave()`)
- [`swiftHook.ts`](../../frooky/agent/src/ios/swift/hook/swiftHook.ts) (`attachSwiftHook()`, `describeThrown()`)
- [`swiftHookEvent.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookEvent.ts)

## Stack Traces

A Swift hook captures native frames only, with `nativeStackTrace: true`; `javaStackTrace` is only for Android.

- **The stack is walked from the call's CPU context,** after `detectUnsafeContext()`, like an Objective-C hook with the Interceptor. On `signal-stack` or `low-stack`, the stack trace is skipped with that reason (see [Native Hooks: Unsafe Calls](./native.md#unsafe-calls)).
- **Swizzled Objective-C callers leave no frames,** see [Objective-C Hooks: Stack Traces](./objc.md#stack-traces).
- **Swift methods show up by their demangled symbols,** as `DebugSymbol` names Swift functions demangled on Darwin.

**Sources:**

- [`iosStackTrace.ts`](../../frooky/agent/src/ios/iosStackTrace.ts)
- [`nativeStackTrace.ts`](../../frooky/agent/src/shared/gum/nativeStackTrace.ts)

## Caching

Besides the [shared caches](./README.md#caching):

| What                                                             | Cached per                                                                                        | Where                                                         |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Types found by their full name                                   | type, for the session                                                                             | `frida-swift-bridge` (`findType()`)                           |
| Types of a module that loads later, by each of their names       | module, until it unloads                                                                          | `swiftRuntimeTypes.ts`                                        |
| Symbols and exports of a module, type methods, mangled names     | module (symbols of up to 8 modules), until all hook files that load at the same time are resolved | `swiftMethodSymbols.ts`                                       |
| Demangled symbols                                                | symbol, for the session                                                                           | `frida-swift-bridge` (`Swift.demangle`)                       |
| Stored fields of structs and classes, and types of enum payloads | type name                                                                                         | `swiftValueTypes.ts` (`storedFieldsOf()`, `payloadTypesOf()`) |
| Decoders and caller filters                                      | hook, when it is installed                                                                        | `SwiftHookManager.install()`                                  |
| Whether a type bridges to Objective-C (`_ObjectiveCBridgeable`)  | type name                                                                                         | `swiftBridging.ts` (`typeBridgesToObjc()`)                    |

**Source:** the files in the `Where` column
