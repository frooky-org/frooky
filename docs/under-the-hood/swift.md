# Under the Hood: Swift Hooks (iOS, Preview)

How frooky hooks methods of Swift classes, structs, enums and protocols (`swiftType:` collections) on iOS.

- What all hook kinds share: [Under the Hood](./README.md), [Decoders](./decoders.md), [Events](./events.md) and [Scripts and Runtimes](./runtime.md)
- How to write Swift hooks, and why they are a preview: [Hook Declaration](../hook-declaration.md#swift-hooks-preview)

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
    - [Code of a Protocol](#code-of-a-protocol)
    - [Calls Through a Protocol](#calls-through-a-protocol)
  - [Install the Hook](#install-the-hook)
  - [Where Each Value Is](#where-each-value-is)
- [Filters](#filters)
- [Decoders](#decoders)
  - [Generic Types](#generic-types)
  - [Values and Bridging](#values-and-bridging)
- [Capture](#capture)
  - [Async Methods](#async-methods)
  - [Set Values](#set-values)
- [Stack Traces](#stack-traces)
- [Caching](#caching)

<!-- /TOC -->

## Overview

The Objective-C runtime has a list of all classes and their methods, with the types of the arguments. Swift has no such list: at runtime, a type has a name and fields, but its methods have no names. So frooky needs four things for each hook, each from another source. For example:

```yaml
swiftType: Foundation.URL
hooks:
  - init(string:)
```

1. **The type,** from the metadata that the Swift compiler has put into each module: `Foundation.URL` is a struct in the module `Foundation`.
2. **The method,** from the symbols of this module. A symbol is a declaration in a short form (mangled): `$s10Foundation3URLV6stringACSgSSh_tcfC` is, demangled, `Foundation.URL.init(string: __shared Swift.String) -> Swift.Optional<Foundation.URL>`.
3. **The registers,** from the size and the fields of each type, and [the rules](#where-each-value-is) by which Swift passes values: the two words of the `String` are in `x0` and `x1`. The `URL?` is returned in memory, at an address that the caller has put into `x8`.
4. **The values,** from their memory: the two words of the `String` have its text, or the address of a longer one. The fields of a `URL` say little, so frooky lets Swift convert it to an `NSURL`, which has a text.

**Sources:**

- [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts) (installs and runs the hooks)
- [`swiftHookKind.ts`](../../frooky/agent/src/ios/swift/swiftHookKind.ts) (what a Swift hook supports), [`inputSwiftHookCollection.ts`](../../frooky/agent/src/shared/input/inputSwiftHookCollection.ts) (its format in a hook file)

## Life of a Hook

```mermaid
flowchart LR
    decl(( )) -->|"type name<br/>or pattern"| types["types of the<br/>loaded modules"]
    types -->|match| symbols["symbols of its module<br/>that name the type"]
    types -->|no match| wait(["waiting"])
    wait -->|"a module loads<br/>that has it"| symbols
    symbols --> compare["compare the method name,<br/>labels and types"]
    compare -->|none fits| nf(["not found"])
    compare -->|fits| plan["work out where<br/>its values are"]
    plan -->|known| hooks(["one hook per method"])
    plan -->|unknown| skip(["no hook, but a warning"])
```

### Load the Swift Bridge

[frida-swift-bridge](https://github.com/frida/frida-swift-bridge) does much of this work: it reads the metadata, parses the symbols, knows the rules for the registers and reads values. [`swiftBridgeWorkarounds.ts`](../../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts) has the workarounds for its bugs and what frooky needs in addition, each with the reason and a proposal for the bridge.

If the app hasn't loaded the Swift runtime (`libswiftCore`), all Swift hooks are `not found`, with a warning.

### Resolve the Type

With the frameworks of iOS, an app has more than 50,000 Swift types loaded. Reading all of them to find one would take seconds, so frooky lets Frida search them, with `ApiResolver("swift")`.

A resolver doesn't know the modules that load later, and a new one would have to index all modules again. So frooky reads the types of a later module from the binary itself (the sections `__swift5_types` and `__swift5_types2`).

For example, a hook names the type `Billing.Invoice`, but the app only loads `Billing.framework` when the user opens the shop. Until then, the hook is `waiting`, with a warning that no type has this name. [Once the framework has loaded](./README.md#ios-no-targetready), frooky searches its types, finds `Invoice` and installs the hook.

- **Short names and patterns** are compared with every ending of a full name: `MD5` and `Insecure.*` both find `CryptoKit.Insecure.MD5`. Only a full name finds exactly one type.
- **A type in an extension** has a longer name in the resolver, e.g. `(extension in Foundation):Foundation.URL.FormatStyle`, so frooky searches with more wildcards than the hook file has. If the bridge can't tell which type is extended, the type has no name, and frooky doesn't find it.
- **Protocols:** if no type has the name, frooky looks for a protocol. The binary has a record for each type that implements one, which the resolver finds too, e.g. nine for `CryptoKit.HashFunction` and about 13,000 for `Swift.Encodable`. There is none for a subclass, so frooky adds the subclasses of these classes.
- **Subclasses:** the binary has the superclass of each class, from which frooky builds an index once. It can't ask the Objective-C runtime, as [for the classes there](./objc.md#resolve-the-class): Swift only registers a class that extends one of another framework when the app first uses it.
- **Two types can have the same name:** private types in two files, or types that two modules add to `URL`. frooky could read a value with the fields of the wrong one, so it skips a method with such a type, with a warning.

**Sources:**

- [`swiftTypeLookup.ts`](../../frooky/agent/src/ios/swift/swiftTypeLookup.ts) (which types a hook means), [`swiftRuntimeTypes.ts`](../../frooky/agent/src/ios/swift/swiftRuntimeTypes.ts) (finds types, protocols and subclasses)
- [`typeLookup.ts`](../../frooky/agent/src/ios/typeLookup.ts) (waits for a type, also for Objective-C), [`loadedClasses.ts`](../../frooky/agent/src/ios/loadedClasses.ts) (notices new modules)

### Resolve the Method

The methods of a type are the symbols of its module whose demangled name starts with the name of the type.

#### Symbols of a Module

`Foundation` alone has over 100,000 symbols, and demangling all of them would take too long. So frooky first searches the mangled names for the words in the name of the type, and only demangles what it finds.

It can't search for the whole name, as a symbol doesn't repeat a word that it already has. In a symbol, the type `MastgAnalytics` of the module `MastgSDK` is `8MastgSDK0A9Analytics`: `8` and `9` are lengths, and `0A` stands for the word `Mastg` of the module. So frooky looks for symbols with both `Mastg` and `Analytics`, demangles them, and keeps those that start with `MastgSDK.MastgAnalytics`.

- **Symbol table and exports:** frooky reads both. The `internal` and `private` methods of an app are only in its symbol table, and many public methods of Apple's frameworks only in the exports.
- **Types of the standard library** have a code in a symbol, e.g. `SS` for `Swift.String`. For these, frooky demangles every symbol that starts with such a code.
- **A pattern or a protocol** can stand for thousands of types, and a search for each would take minutes. If the name of the method has no wildcard, frooky searches each module once for the words in this name, and sorts the methods that it finds by their type.
- **Extensions:** if an app adds a method to `Foundation.URL`, the symbol is in the app. So frooky only finds it [by its mangled symbol](../hook-declaration.md#swift-hooks-preview), for which it also searches the other modules. If the extension has a `where` clause, frooky skips the method, as the bridge doesn't know which hidden arguments it takes.
- **Dispatch thunks:** on a device, some methods of Apple's classes have no symbol, e.g. `JSONEncoder.encode(_:)`. But their thunk has one, a small function through which other modules call the method. So frooky hooks the thunk, which gets the arguments in the same registers.

#### Match the Declaration

The bridge parses the demangled name of each method. It also parses the types in the hook file, as a second parser could read a name in another way.

The types in `params` select an overload. They have the names of Apple's documentation, and a symbol often has others. So frooky compares what they mean:

| In the hook file      | In the symbol              | Why it fits                                                                              |
| --------------------- | -------------------------- | ---------------------------------------------------------------------------------------- |
| `String`              | `__shared Swift.String`    | The module can be left out. Of the modifiers, only `inout` changes where a value is      |
| `[Int]`               | `Swift.Array<Swift.Int>`   | Swift has short forms                                                                    |
| `Data.WritingOptions` | `__C.NSDataWritingOptions` | Swift gives some types of C a nested name. frooky joins its parts and puts `NS` in front |
| `TimeInterval`        | `Swift.Double`             | A symbol doesn't have the name of a type alias. frooky only knows this one               |
| Any type              | `A`                        | A generic parameter can be every type                                                    |

- **If no method fits,** the hook is `not found`. A release build often has the types of the app, but no symbols of their methods. The warning then says so.
- **If the bridge can't parse a name,** frooky skips the method, with a warning if it can be the declared one.

#### Initializers of Classes

Swift compiles an initializer of a class into two functions: `init` runs on an object that exists already, and `__allocating_init` creates the object first. Optimized code mostly creates the object itself and calls `init`. Other code calls `__allocating_init`, which calls `init` or has a copy of it.

So frooky hooks both, and leaves out an `init` that `__allocating_init` calls. Each new object then has one event, with its `objectId` from the return value.

#### Inherited Methods

A class has no symbol for a method that it only inherits. So frooky also looks in its Swift superclasses, the nearest first, and hooks the overloads there that no class below them overrides. This hook gets the calls on all objects of the superclass. So in each call, frooky first looks at the class of the object in `x20`. If it isn't the named class or a subclass of it, the call is dropped.

This doesn't work for a static method, as its call has no object, see [Inherited Methods](../hook-declaration.md#inherited-methods). For mangled symbols and initializers, frooky doesn't look in the superclasses.

#### Code of a Protocol

The code in an `extension` of a protocol is one function for all types that use it. Its symbol starts with the name of the protocol, e.g. `(extension in CryptoKit):CryptoKit.HashFunction.hash<A where A1: Foundation.DataProtocol>(data: A1) -> A.Digest`.

- **Which type a call is for:** Swift passes the metadata of the type in a register behind the arguments, as for a [generic parameter](#generic-types). In the symbol, it is the letter `A`. If the hook file names a type and not the protocol, frooky compares the two in each call.
- **An associated type,** here the `A.Digest`, isn't passed. frooky asks the runtime for it: for `SHA256`, it is `SHA256Digest`.
- **The bridge doesn't know the letter `A` of a protocol.** So frooky gives it the signature of a function that takes the same values and has `A` as its own generic parameter.
- **A stripped module has no names for its functions,** also if the protocol is one of iOS. If the optimizer sees that no code calls a method through the protocol, it even removes the function.
- **A type can implement protocols of 70 modules,** e.g. `String`, and to read all of their symbols would take seconds. So for a hook on a type, frooky only searches what they export. If the type has the method itself, it also leaves out the protocols that other libraries of iOS add to it, e.g. those of SwiftUI for `URL`: the documentation of the type doesn't list these overloads either.

#### Calls Through a Protocol

If code only knows that a value implements a protocol, it can't call the method itself. So each type has a small function for each method of the protocol, the _witness_, whose address is in a table. Mostly, a witness only calls the method, and frooky sees the call there.

In an optimized framework, a witness can have a copy of the code instead. For example, `SHA256.hash(data:)` calls `finalize()` through the protocol, and this never runs `SHA256.finalize()`. A hook on it would miss the most common way to create a hash.

So frooky also looks at the witnesses of the methods that it hooks. It reads their addresses from the record that says that the type implements the protocol, and their machine code. If a witness doesn't call the method, frooky hooks it too, and the event looks the same. The log has a second line for it: `Hooked CryptoKit.SHA256.finalize() for calls through CryptoKit.HashFunction`.

This only works for the methods of a framework's protocol that are neither generic nor `async`.

**In a stripped app,** the witnesses are the only way to the app's own methods. The app has no names for them, but the framework exports the names of what its protocol declares. For example, `Swift.Encodable` declares `encode(to:)`, and the record of the app says at which address `DemoResult` has it. So if a binary of the app has no names for its witnesses, frooky hooks them under the name of the protocol's method. For an `async` method, the record leads to another one, which has the address of the code and how much memory the call needs.

The optimizer can turn a witness into a jump to the method, or let two types share one. Then other calls run the same code, and they don't pass the type that a witness gets. So frooky first checks that the register has the type of the hook, and drops the call otherwise, before it reads any argument.

**Sources:**

- [`swiftMethodResolver.ts`](../../frooky/agent/src/ios/swift/hook/swiftMethodResolver.ts) (which methods a hook means), [`swiftWitnesses.ts`](../../frooky/agent/src/ios/swift/swiftWitnesses.ts) (calls through a protocol), [`swiftReceivers.ts`](../../frooky/agent/src/ios/swift/hook/swiftReceivers.ts) (compares the type of a value in a call)
- [`swiftMethodSymbols.ts`](../../frooky/agent/src/ios/swift/swiftMethodSymbols.ts) (searches the symbols, start at `findTypeMethods()`)
- [`swiftMethodDeclaration.ts`](../../frooky/agent/src/ios/swift/swiftMethodDeclaration.ts) (names and labels of methods), [`swiftTypeNames.ts`](../../frooky/agent/src/ios/swift/swiftTypeNames.ts) (compares types)

### Install the Hook

A Swift method is native code, so frooky hooks it with Frida's Interceptor, with [one listener](./README.md#several-hooks-on-one-method-or-function) for all hooks of the method. The listener takes the values out of the registers. Which one a method gets depends on its values:

| The method                                                                                             | Its listener             | Why                                                                                           |
| ------------------------------------------------------------------------------------------------------ | ------------------------ | --------------------------------------------------------------------------------------------- |
| Only has values that frooky can read itself, e.g. numbers, `String`, `Data`, collections, most structs | frooky's own             | It works out once where each value is. The bridge does this in every call, which takes longer |
| Is generic, `async` or `throws(E)`, or has an `inout` parameter, a closure or arguments on the stack   | The bridge's             | Only the bridge can read these                                                                |
| Has a type of C that the bridge doesn't know, e.g. `Data.WritingOptions`                               | A second one of frooky's | The bridge can't hook it                                                                      |

- **Two methods in one function:** the linker of a release build keeps only one copy of functions with the same machine code. If both methods are hooked, frooky records each call for both, with a warning, as nothing tells which one was called. If their values have other types, it only hooks the first one.
- **Never [swizzled](./objc.md#swizzling):** Swift calls a method by its address or through a table in the class, which frooky doesn't change. So on an iPhone without a jailbreak, a Swift hook needs an app that is prepared with [`gum-graft`](../ios.md#frida-gadget-with-gum-graft). On a method of Apple's, it then only records [the calls from the app's own binaries](../ios.md#missing-events).

**Sources:** [`swiftHook.ts`](../../frooky/agent/src/ios/swift/hook/swiftHook.ts) (chooses the listener, start at `attachSwiftHook()`), [`swiftBridgeWorkarounds.ts`](../../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts) (frooky's own listeners)

### Where Each Value Is

Swift passes values in another way than C. The main rules on ARM64:

| Argument                                                                                    | Where it is                                          |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| An integer, a `Bool`, a pointer or an object                                                | In the next free register of `x0` to `x7`            |
| A `Double` or a `Float`                                                                     | In the next free register of `d0` to `d7`            |
| A value of up to 4 parts, e.g. the two words of a `String`, or the fields of a small struct | Each part in a register. Small fields share one      |
| A larger one, an `Any`, or a struct of a library that isn't `@frozen`                       | In memory, with its address in the next `x` register |

Arguments that find no free register are on the stack. A return value is where a first argument would be. But if it is in memory, the caller has put the address into `x8`. `x20` has the object whose method is called, and `x21` the error that a method throws.

The metadata has the size and the fields of a type. Two facts are missing there, so frooky has a table for each, generated from the iOS SDK:

- **Whether a type of a library is `@frozen`:** a `Data` and a `URL` are both 16 bytes large. But a `Data` is passed in two registers and a `URL` by its address, as `Data` is `@frozen`: its fields never change, so an app may know them.
- **The number behind an enum or option set of C:** `Data.WritingOptions` is an integer of 64 bits. The framework that declares it has no Swift metadata for it.

These facts are part of the ABI and never change, so the tables of the newest SDK fit every version of iOS. Only newer types are missing. A method with such an enum can't be hooked, and the first word of such a `@frozen` struct can be taken for an address.

**Sources:** [`frozenSwiftTypes.generated.ts`](../../frooky/agent/src/ios/swift/frozenSwiftTypes.generated.ts) and [`importedCTypes.generated.ts`](../../frooky/agent/src/ios/native/decoders/framework/importedCTypes.generated.ts) (the tables, see the [`update-swift-abi`](../../.agents/skills/update-swift-abi/SKILL.md) skill)

## Filters

A `callerFilter` compares the return address of the call with the addresses of the matching modules, as in a [native hook](./native.md#caller-filters). Swift adds a problem: the bridge reads all arguments of a call before it calls the hook, which takes most of the time. For a call that is dropped, this work is wasted.

So frooky puts its own check in front of the listener of the bridge (Issue 11 in [`swiftBridgeWorkarounds.ts`](../../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts)). For example, a hook on `URL.init(string:)` has `callerFilter: { startsWith: MyApp }`, and a framework of iOS creates 500 URLs. frooky drops these calls without reading a single text. Only if `MyApp` creates a URL, the listener gets the call and reads the `String`.

The check always runs in JavaScript, and not in C as for native hooks, so a dropped call takes [a bit longer](../performance.md#dropped-calls).

`argFilter` and `returnFilter` work [as in all hooks](./README.md#argument-and-return-filters). There are no blocked Swift methods.

**Sources:** [`nativeCallerFilter.ts`](../../frooky/agent/src/shared/gum/nativeCallerFilter.ts) (compares the address), [`swiftBridgeWorkarounds.ts`](../../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts) (Issue 11, the check in front of the listener)

## Decoders

Swift hooks share [the way to a decoder](./decoders.md) with all other hooks, and [Decoders for Swift Hooks](../decoders/swift.md) says what the event shows. What is special is how frooky learns the type of a value:

| Declared as             | What says the type                                                                |
| ----------------------- | --------------------------------------------------------------------------------- |
| `String`, `MyApp.Point` | The symbol of the method                                                          |
| `Any`, a protocol       | The value: Swift keeps the address of its type next to it                         |
| A class                 | The object: it starts with its class, which can be a subclass of the declared one |
| A generic parameter     | The call, see [Generic Types](#generic-types)                                     |

The metadata of this type has the fields of a struct or a class, also private ones, and the cases of an enum. So frooky can show types that it doesn't know. If a library or an app is built without this part of the metadata, the event only has an address.

- **An object of a Swift class is an object of Objective-C too.** Its `-description` gives the `description` or `debugDescription` that the class has in Swift. If it has none, frooky shows the class and the address, see [Objects](./objc.md#objects).
- **An object of Objective-C or Core Foundation,** e.g. a `SecKey`, is read as in an Objective-C hook.
- **An address without an object:** asking the runtime for its class can end the app, so frooky first checks that there is an object. In a field that doesn't keep its object alive (`unowned(unsafe)`, `Unmanaged<T>`), it also checks that the object isn't freed.
- **A guessed type:** the bridge gives some values without their type, e.g. only a number. frooky then guesses it to choose the decoder, and the event doesn't show it.

### Generic Types

In generic code, a symbol only has a letter in the place of a type. For `HMAC<SHA256>.authenticationCode(for: data, using: key)` of CryptoKit, it says that the method takes an `A1` and returns a `HashedAuthenticationCode<A>`.

The method doesn't know how large an `A1` is, so the caller passes the address of the value. Behind the normal arguments, it passes what the letters stand for: the metadata of `SHA256` and `Data`. The bridge finds them there, and frooky puts their names in the place of the letters, once for each combination of types.

So the event has the `swiftType` `CryptoKit.HMAC<CryptoKit.SHA256>`, and an argument of the type `Foundation.Data`.

**Some values of a generic method are in registers after all:** an object, if the letter can only be a class, as in `<T: UIViewController>`, and a value that has the same size for every type, e.g. an `UnsafeBufferPointer<A>`. The bridge looks for an address here too. So frooky gives it a signature that has numbers in the place of these values. Once the call has said what the letters stand for, frooky makes the value of these numbers (Issue 4 in [`swiftBridgeWorkarounds.ts`](../../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts)).

### Values and Bridging

The bridge reads most values field by field. This takes long, and it always reads the whole value. So frooky knows how common values are stored, and mostly reads only what the event shows:

| Value               | In memory                                                                                                                    | What frooky reads                                             |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `String`            | Two words, with up to 15 bytes of text in them, or with the address of a longer text                                         | The whole text, of which the event has `maxLength` characters |
| `Data`              | Two words, with up to 14 bytes in them, or with the address of a buffer                                                      | The first `maxLength` bytes                                   |
| `Date`              | The number of seconds since 2001                                                                                             | The number                                                    |
| `Array`             | The address of the number of elements, with the elements behind it                                                           | The first `maxItems` elements                                 |
| `Set`, `Dictionary` | The address of a hash table, with a bit for each slot in use                                                                 | The first `maxItems` slots in use                             |
| `Optional`          | `nil` is a value that the type can't have, e.g. the address 0. Otherwise, an extra byte says it                              | The value, or `null`                                          |
| An enum             | The value of the case, e.g. the `1.5` of `.ratio(1.5)`, and the number of the case, often in bits that the value doesn't use | The case, and its value from a copy without these bits        |

- **Collections of Objective-C:** an array from Objective-C code is an `NSArray`, which a bit in its address says. frooky then reads it as in an Objective-C hook, and the same way an `NSSet` or an `NSDictionary`.
- **A new version of Swift** could change the layout of a collection, as it isn't part of the stable ABI.

**Apple's types with private fields,** e.g. a `URL`, a `UUID` or a `URLRequest`: the fields say little, and can change with each version of iOS. But Swift can convert these types to a class of Objective-C, which has a text. So frooky lets Swift do that, reads the text and releases the object.

An app can define such a conversion for its own types too. frooky doesn't use it, as decoding [runs no code of the app](../decoders/README.md#what-is-a-decoder), and shows the fields instead.

**Sources:**

- [`swiftDecoderResolver.ts`](../../frooky/agent/src/ios/swift/decoders/framework/swiftDecoderResolver.ts) (the type of a value and its members), [`swiftRegistry.ts`](../../frooky/agent/src/ios/swift/decoders/framework/swiftRegistry.ts) (the known types), [`swiftDecodingRules.ts`](../../frooky/agent/src/ios/swift/decoders/framework/swiftDecodingRules.ts) (all others)
- [`swiftMemoryReaders.ts`](../../frooky/agent/src/ios/swift/decoders/helpers/swiftMemoryReaders.ts) (reads values from memory), [`swiftValueTypes.ts`](../../frooky/agent/src/ios/swift/decoders/helpers/swiftValueTypes.ts) (fields and cases)
- [`swiftBridging.ts`](../../frooky/agent/src/ios/swift/decoders/helpers/swiftBridging.ts) (which types convert to Objective-C), [`swiftGenerics.ts`](../../frooky/agent/src/ios/swift/swiftGenerics.ts) (generic types)

## Capture

A recorded call goes through the [common steps](./events.md#capture-an-event). What is special in Swift:

- **The `objectId`** is the address of the object in `x20`. Static methods, structs and enums have none.
- **The `objectClass`** is the class of this object. A `static` or `class` method of a class has the class itself in `x20`, and the code of a protocol has the type in another register. Optimized code doesn't have to pass what a method doesn't use, so frooky checks that `x20` has the class of the method or a subclass of it. If the call doesn't say the type, e.g. for a struct, the event has the one with the code.
- **An `inout` argument** is the address of the caller's variable. frooky reads the variable before and after the call.
- **A thrown error** is in an object that is also an `NSError`, from which frooky takes the text. The type is that of the error in it, e.g. `MyApp.LoginError`, or for an error from Objective-C its domain. A typed throw (`throws(E)`) has no such object, so the bridge reads the error like any other value of the type `E`.

### Async Methods

A normal method is done when it returns. An `async` method also returns when it has to wait, and goes on later, maybe on another thread. When it is done, it jumps to an address that its caller has left in the async context, a block of memory to which `x22` points. So frooky puts an address of its own there.

For example, an app calls `fetchToken(user: "admin")`, which waits for a server:

```mermaid
sequenceDiagram
    participant C as Caller
    participant F as frooky
    participant M as fetchToken
    C->>F: call, with the address where the caller goes on
    F->>F: read "admin" and exchange the address
    F->>M: run the method
    M-->>C: wait: the thread does something else
    M->>F: done, on any thread: jump to the new address
    F->>F: read the result and record the event
    F->>C: jump to the address of the caller
```

Many calls can wait at the same time, so frooky finds the arguments of a call again by the address of its async context. An error that the method throws is in `x20`.

Each async context starts with the address of the one of its caller. This is how frooky knows that an overload was called by another one of the same hook, and [records the call only once](./events.md#capture-an-event).

**On an iPhone without a jailbreak,** this doesn't work: at the new address is machine code that the bridge writes at runtime, which iOS forbids. So frooky leaves the address as it is, and hooks the function where the caller goes on.

This is only possible if `gum-graft` has prepared this function, as it does with those of the app. If a library of iOS awaits the method, the call is recorded without its result, and frooky warns once for the hook.

### Set Values

[Set Values](./README.md#set-values) explains how a [`set`](../set-values.md#swift) works in all kinds of hooks. In a Swift hook, a `String` needs special care.

Swift counts how often a longer text is in use, and frees it when nobody uses it any more. Some methods take over the text that they get, others only borrow it. With a wrong count, the text would be freed while the app still reads it.

So frooky creates the `String` like a text in the source code of an app. Swift never counts or frees such a text, so it doesn't matter who uses it.

**Sources:**

- [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts) (the steps of a call), [`swiftHook.ts`](../../frooky/agent/src/ios/swift/hook/swiftHook.ts) (thrown errors)
- [`swiftBridgeWorkarounds.ts`](../../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts) (Issues 13 and 17, `async` methods), [`swiftSetValue.ts`](../../frooky/agent/src/ios/swift/hook/swiftSetValue.ts) (setting values)

## Stack Traces

With `nativeStackTrace: true`, frooky walks the stack from the registers of the call, with the same [checks](./native.md#unsafe-calls) as for a native hook. Swift methods have their demangled names, as Frida demangles them on iOS. A swizzled Objective-C method among the callers is handled as in [Objective-C hooks](./objc.md#stack-traces).

**Sources:** [`iosStackTrace.ts`](../../frooky/agent/src/ios/iosStackTrace.ts), [`nativeStackTrace.ts`](../../frooky/agent/src/shared/gum/nativeStackTrace.ts)

## Caching

Besides the [shared caches](./README.md#caching):

| What                                                                         | Kept                                                                | Where                                                              |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------ |
| A type that was found by its full name, and each demangled symbol            | For the session                                                     | `frida-swift-bridge`                                               |
| The types of a module that has loaded later                                  | Until the module unloads                                            | `swiftRuntimeTypes.ts`                                             |
| The superclass of each class                                                 | Until another module loads                                          | `swiftRuntimeTypes.ts`                                             |
| The symbols of a module, and those that each search has found                | While hook files are loaded, as those of a framework take megabytes | `swiftMethodSymbols.ts`                                            |
| Decoders, also those for each combination of types in generic code           | As long as the hook                                                 | `swiftHookManager.ts`                                              |
| The parsed name of a type, how its values are read, its fields and its cases | For the session                                                     | `swiftTypeNames.ts`, `swiftMemoryReaders.ts`, `swiftValueTypes.ts` |
| That a type isn't loaded                                                     | Until hooks are installed again, as a library can bring it          | `swiftValueTypes.ts`                                               |
| Whether a type converts to a class of Objective-C                            | For the session                                                     | `swiftBridging.ts`                                                 |

A search for a word takes several milliseconds. With the pattern `Foundation.URL*`, frooky only searches once for `URL`, and finds the methods of `URL.Template` in the result.

**Source:** the files in the `Where` column
