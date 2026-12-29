# Under the Hood: Workarounds for the Swift Bridge (iOS, Preview)

What `frida-swift-bridge` lacks for the hooks of frooky, and what frooky does instead. [Swift Hooks](./swift.md) describes how frooky uses the bridge.

> [!NOTE]
> **Optional reading.** You don't need this page to use frooky, to write hook files or to read the output: the pages of the [documentation index](../README.md) have all you need for that.

<!-- TOC -->

- [Bugs Worked Around in frooky](#bugs-worked-around-in-frooky)
  - [Issue 1: `Optional` Isn't Unwrapped](#issue-1-optional-isnt-unwrapped)
  - [Issue 2: Types of C Without Metadata](#issue-2-types-of-c-without-metadata)
  - [Issue 4: The Signature of a Function](#issue-4-the-signature-of-a-function)
  - [Issue 8: Names That the Parser Can't Read](#issue-8-names-that-the-parser-cant-read)
  - [Issue 9: Fields That Have Moved](#issue-9-fields-that-have-moved)
  - [Issue 10: Values That Become `null`](#issue-10-values-that-become-null)
  - [Issue 11: The Address of an `NSError`](#issue-11-the-address-of-an-nserror)
- [Features Added in frooky](#features-added-in-frooky)
  - [Issue 3: `Character` and `CGFloat` as Plain Values](#issue-3-character-and-cgfloat-as-plain-values)
  - [Issue 5: Skipping a Call](#issue-5-skipping-a-call)
  - [Issue 6: Less Time per Call](#issue-6-less-time-per-call)
  - [Issue 7: `async` Results Without a Jailbreak](#issue-7-async-results-without-a-jailbreak)
  - [Issue 12: Calling Swift Without a Jailbreak](#issue-12-calling-swift-without-a-jailbreak)
  - [Issue 13: An Object for Every Struct](#issue-13-an-object-for-every-struct)
  - [Issue 14: A Limit for Collections](#issue-14-a-limit-for-collections)
  - [Issue 15: One `this` for an `async` Call](#issue-15-one-this-for-an-async-call)
  - [Issue 16: `isSwiftObject()` for Any Value](#issue-16-isswiftobject-for-any-value)
  - [Issue 17: A Weak Reference in One Field](#issue-17-a-weak-reference-in-one-field)
  - [Time Saved (iPhone, iOS 27.3)](#time-saved-iphone-ios-273)
- [Open Bugs](#open-bugs)
- [Possible Upstream Enhancements](#possible-upstream-enhancements)

<!-- /TOC -->

frooky uses `frida-swift-bridge` `4.0.0-preview.1`, and this page describes that version. Each issue has a number, under which [`swiftBridgeWorkarounds.ts`](../../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts) has its code and a proposal for a pull request. Once a release of the bridge has the change, this code can be removed. Paths such as `runtime/interceptor.ts` are files of the bridge.

## Bugs Worked Around in frooky

### Issue 1: `Optional` Isn't Unwrapped

A hook gets an `Int?` as `{ some: 5 }` or `"none"`, and a `URL?` as an object of the type `Swift.Optional<Foundation.URL>`. A script that calls a method through the bridge gets the value or `null` instead.

- **frooky** takes the value out of both forms.
- **Upstream:** `decodeBorrowedValue()` (`runtime/interceptor.ts`) could unwrap an `Optional`, as `decodeReturn()` (`runtime/method.ts`) does.

### Issue 2: Types of C Without Metadata

A hook on `Data.write(to:options:)` fails with `could not resolve type: __C.NSDataWritingOptions`. The bridge only knows a type of C that is a class or protocol of Objective-C or has Swift metadata. Apple's frameworks have none for their C enums, option sets (`NS_OPTIONS`) and typed constants (`NS_TYPED_ENUM`), e.g. `NSURLRequestCachePolicy` and `NSURLResourceKey`.

- **frooky** reads the registers of such a method itself, with [a table](./swift.md#where-each-value-is) of the C type behind each name. This only works on ARM64 and for arguments in registers, but not with generic values or in an `async` method.
- **Upstream:** a function to register the C type of a name, or a table of Apple's types, for `resolveObjCType()` (`runtime/symbolication.ts`) and `planType()` (`runtime/interceptor.ts`). The mangled names of a struct and an enum of C could work too (`So<length><name>V` and `O`).

### Issue 4: The Signature of a Function

To hook an address, the bridge takes the signature from the symbol at this address. That can be the wrong one:

1. **A dispatch thunk,** a small function through which other modules call a method of a class: `attach()` throws `could not parse signature: dispatch thunk of ...`. On a device, some methods of Apple's frameworks have no other symbol, e.g. `Foundation.JSONEncoder.encode(_:)`.
2. **A name that the parser can't read,** see [Issue 8](#issue-8-names-that-the-parser-cant-read).
3. **One of several functions,** as the linker of a release build keeps only one copy of the same machine code. The bridge then reads the arguments as the last of these functions takes them.

- **frooky** knows the symbol of the method. When the bridge asks for the module at the address, frooky gives it one that only has this symbol. A thunk gets the symbol of its method, which takes the arguments in the same registers.
- **Upstream:** `attach()` and `attachAsync()` could have an option `signature`, and `parsedSignatureAt()` (`runtime/interceptor.ts`) could leave out the words `dispatch thunk of`.

### Issue 8: Names That the Parser Can't Read

`parseTypeExpr()` and `parseSwiftSignature()` (`runtime/type-expr.ts`) return `null` for a name with one of these:

- a private type: `MyApp.(Token in _52A3...)`
- a type in an extension: `(extension in Foundation):Swift.String.Comparator`
- a closure with a global actor: `@Swift.MainActor () -> ()`

If a closure is `nonisolated(nonsending)` or returns a `sending` value, `parseSwiftSignature()` finds more parameters than the method has.

- **frooky** gives the parser a plain identifier in place of a private name or an extension, and puts the name back into the result. It leaves out the modifiers of closures.
- **Still not possible** are parameter packs (`Pack{repeat A}`), an extension with a `where` clause inside the type of an argument, and an opaque return type (`some P`). frooky skips a method with one of them.
- **Upstream:** the parser could read a private name as one part of a type, and skip extensions and these modifiers.

### Issue 9: Fields That Have Moved

If a superclass of Objective-C, e.g. `UIResponder`, is larger than in the SDK that a Swift class was built with, the Objective-C runtime moves the fields of the class. It corrects the offsets of the instance variables, but not those in the Swift metadata, which the bridge reads. A field then has a wrong value, or reading it ends the app.

For example, the fields of `SwiftUI.AppSceneDelegate` on iOS 27.3 are 8 bytes further than the metadata says, but only on a device and not in the Simulator.

- **frooky** asks the Objective-C runtime for the offsets.
- **Upstream:** `enumerateClassFields()` (`abi/class-metadata.ts`) could do the same, with `ivar_getOffset()`.

### Issue 10: Values That Become `null`

`readValue()` (`abi/instance.ts`) returns `null` for a kind of value that it doesn't know, as if there were none. A typed pointer such as `UnsafePointer<Int>` arrives as `{ _rawValue: null }`, also as an argument. A closure or an object of Core Foundation in a field arrives as `null`.

- **frooky** reads the address itself. But in some methods, e.g. `async` and generic ones, [the bridge still reads the arguments](./swift.md#install-the-hook). There, frooky shows a typed pointer as `"unknown address"`.
- **Upstream:** `readValue()` could read the first word of these three kinds (`Builtin.RawPointer`, `Function` and `ForeignClass`), and throw an error for any other.

### Issue 11: The Address of an `NSError`

An `any Error` is a pointer to a box with the error in it, but an `NSError` has no box. Swift then writes the pointer to the object into memory that the caller provides, and returns the address of this memory. The bridge keeps no reference to it. After the next garbage collection, reading the error gives a wrong value or an access violation.

- **frooky** uses the address of the `any Error` itself, which has the same pointer.
- **Upstream:** `projectErrorExistential()` (`abi/existential.ts`) could return this address, or keep the memory together with the result.

## Features Added in frooky

These are no bugs: the bridge works as designed, but frooky needs more.

### Issue 3: `Character` and `CGFloat` as Plain Values

The bridge returns the fields of every struct that it has no reader for. These two have one field, so they arrive as `{ _str: "A" }` and `{ native: 1.5 }`.

- **frooky** takes the value out of the field.
- **Upstream:** `PRIMITIVE_READERS` (`abi/instance.ts`) and the tables for writing could have both. Some versions of iOS name the second one `CoreFoundation.CGFloat`.

### Issue 5: Skipping a Call

The bridge reads all arguments of a call before it calls the hook, which only then sees where the call comes from. If a `callerFilter` drops the call, nobody needs them.

- **frooky** exchanges the global `Interceptor` while the bridge attaches. The one of frooky puts a check in front of the bridge's listener, which then doesn't get dropped calls.
- **Upstream:** `attach()` and `attachAsync()` (`runtime/interceptor.ts`) could have an option for a function that decides about a call before the arguments are read.

### Issue 6: Less Time per Call

In every call, the bridge goes through the metadata of each type to find and to read its value. For an `Int`, this takes [many times longer](#time-saved-iphone-ios-273) than reading it.

- **frooky** does this once, when it installs the hook, if it can [read the values of the method itself](./swift.md#install-the-hook).
- **Upstream:** `attach()` (`runtime/interceptor.ts`) could plan the registers and the readers once, and define `self` and `typeArguments` on a prototype instead of on each call.

### Issue 7: `async` Results Without a Jailbreak

To see when an `async` call is done, the bridge replaces the address where the caller goes on. The new one leads to machine code that the bridge writes at runtime. On an iPhone without a jailbreak, iOS ends an app that runs new code.

- **frooky** [hooks the function where the caller goes on](./swift.md#async-methods), and passes the registers to the function of the bridge that reads the result. If this function wasn't prepared with `gum-graft`, the call is recorded without its result.
- **Upstream:** `attachAsync()` (`runtime/interceptor.ts`) could attach to this address (`ResumeParent` in the async context) if code signing is required.

### Issue 12: Calling Swift Without a Jailbreak

The bridge also writes machine code to call a function of Swift: for `$call()`, for `init()`, and for `writeValue()` with a `String` or an array. `writeValue()` also doesn't know tuples, e.g. the one in a `Foundation.UUID`.

- **frooky** only calls functions of `libswiftCore` whose arguments and results are in the same registers as in C, so Frida's `NativeFunction` is enough. One of them converts a value to its object of Objective-C, e.g. a `URL`. The elements of a tuple are written one by one.
- **Upstream:** `makeSwiftNativeFunction()` (`runtime/calling-convention.ts`) could use a `NativeFunction` if all arguments are in `x0` to `x7` and the result is in `x0` and `x1`. `planWrite()` (`abi/instance.ts`) could write tuples.

### Issue 13: An Object for Every Struct

The bridge copies a struct into a JavaScript object if it can copy all of its fields, e.g. a `Foundation.URLQueryItem` of Swift 6, which only has `String`s. But frooky needs the struct itself to convert it to its object of Objective-C.

- **frooky** creates a new struct from the copied fields.
- **Upstream:** `attach()` could have an option to pass on every struct as an object that refers to its memory. Now `decodeBorrowedValue()` (`runtime/interceptor.ts`) decides that, by `embedsManagedReference()` (`abi/instance.ts`).

### Issue 14: A Limit for Collections

`$container()` (`abi/container.ts`) reads all elements of an array, a `Set` or a `Dictionary`, but an event only has `maxItems` of them. If an app passes a buffer of a million bytes (`[UInt8]`), its thread waits until all are read.

- **frooky** reads the elements from the same memory, but only as many as it needs.
- **Upstream:** `$container()` could have an option for the number of elements, and say how many there are.

### Issue 15: One `this` for an `async` Call

In a hook on a normal method, `onEnter` and `onLeave` have the same `this`, so a script can keep something for the call in it. For an `async` method, `onComplete` gets a new one, as it can run on another thread.

- **frooky** keeps this data itself, by the address of the call's async context, which both functions know.
- **Upstream:** `attachAsync()` (`runtime/interceptor.ts`) could pass the `this` of `onEnter` on.

### Issue 16: `isSwiftObject()` for Any Value

`isSwiftObject()` (`runtime/method.ts`) is meant for the result of a call, so its parameter has the type `CallResult`. A hook gets values of the type `unknown`.

- **frooky** casts the value.
- **Upstream:** the parameter could be `unknown`.

### Issue 17: A Weak Reference in One Field

A weak reference isn't the address of its object: only the Swift runtime can load it. The bridge does this in `readField()` (`abi/instance.ts`), but `frida-swift-bridge/abi` only exports `readObject()`, which reads all fields of an object.

- **frooky** does the same for one field, with functions of the Swift runtime.
- **Upstream:** the bridge could export `readField()`.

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

- **A `Bool` is read as a whole byte** (`PRIMITIVE_READERS` in `abi/instance.ts`), but Swift only defines its lowest bit. frooky only reads this bit, where it reads the `Bool` itself. The bridge still reads those of [some methods](./swift.md#install-the-hook), e.g. `async` ones.
- **`Swift.markFrozen()` has no effect on enums.** `isResilientNominal()` (`runtime/calling-convention.ts`) decides by whether an enum exports the numbers of its cases, before it looks at what was marked. frooky marks the `@frozen` enums of its table all the same.
- **A type of a missing library:** a module can list a type of another module that is only linked weakly. If this module is missing, `resolveTypeMetadataRecord()` (`image/sections.ts`) returns the address 0 like any other, and reading it is an access violation. frooky only reads such a list for a module that loads later. If this fails, it uses the types that it has read until then.

## Possible Upstream Enhancements

No bugs either. frooky's code for these only uses the public interfaces of the bridge and of Frida. An upstream change could make it simpler.

**`@frozen` types of Apple's SDKs** (`runtime/calling-convention.ts`, `isResilientNominal()`):

- A binary doesn't record which public structs of a library are `@frozen`, so the bridge looks at the code of an exported method to see how a struct is passed. For a generic struct, e.g. `Combine.AnyPublisher`, or if no method is exported, as all of them are `@inlinable`, it assumes that a struct of Apple's is passed by its address.
- `Swift.markFrozen()` is the API to tell it. frooky calls it for every type of [its table](./swift.md#where-each-value-is).
- **Upstream** could ship such a list of the SDK, as it does for the standard library (`RESILIENT_STDLIB_STRUCTS`), or look at specialized versions of a generic struct.

**Methods without exports** (`runtime/method.ts` and `runtime/symbol-index.ts`, `enumerateMethods()`):

- To save memory, the bridge takes the methods of a type from the exports of a module, and from its symbol table only the initializers. So it misses the `internal` and `private` methods of an app. frooky [searches the symbol table](./swift.md#symbols-of-a-module) itself.
- **Upstream** could read the whole symbol table of the app's main binary, which is small.

**More of `/abi`** (`abi.ts`):

- `frida-swift-bridge/abi` doesn't export the functions that split a value into its registers (`loweredScalars()`, `ArgumentAllocator`, `placeResultScalars()` and `floatClass()`). The workarounds of Issues 2 and 6 have to do this again.
- `readString()` has no limit, so frooky always reads a whole `String`.

**Names of types in an extension** (`abi/context-descriptor.ts`, `computeFullTypeName()`):

- If the bridge can't tell which type is extended, a type in the extension has no name. Its metadata has one, which the bridge uses for `$type.name`.
- When frooky searches for a type, it has no metadata yet, so it [doesn't find](./swift.md#resolve-the-type) such a type.

**Thrown errors** (`runtime/thrown-error.ts`, `decodeThrownError()`):

- The bridge passes on the value of an error, but not its type, and an `NSError` as `null`.
- frooky takes the error from its register and [reads it as an `NSError`](./swift.md#capture), which has the type and a text.
