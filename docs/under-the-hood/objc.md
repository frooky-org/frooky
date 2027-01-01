# Under the Hood: Objective-C Hooks (iOS)

How frooky hooks methods of Objective-C classes (`objcClass:` collections) on iOS.

- What all hook kinds share: [Under the Hood](./README.md), [Decoders](./decoders.md), [Events](./events.md) and [Scripts and Runtimes](./runtime.md)
- How to write Objective-C hooks: [Hook Declaration](../hook-declaration.md#objective-c-hooks)

> [!NOTE]
> **Optional reading.** You don't need this page to use frooky, to write hook files or to read the output: the pages of the [documentation index](../README.md) have all you need for that.

<!-- TOC -->

- [Overview](#overview)
- [Life of a Hook](#life-of-a-hook)
  - [Resolve the Class](#resolve-the-class)
  - [Resolve the Method](#resolve-the-method)
  - [Install the Hook](#install-the-hook)
  - [Swizzling](#swizzling)
    - [When frooky Swizzles](#when-frooky-swizzles)
    - [The Swizzle](#the-swizzle)
  - [Timing](#timing)
- [Filters](#filters)
  - [Caller Filters](#caller-filters)
    - [Which Listener a Method Gets](#which-listener-a-method-gets)
  - [Argument Filters](#argument-filters)
- [Decoders](#decoders)
  - [Structs](#structs)
  - [Objects](#objects)
    - [Check the Address](#check-the-address)
    - [Avoid Code of the App](#avoid-code-of-the-app)
    - [Show the Fields](#show-the-fields)
    - [Call Methods](#call-methods)
- [Capture](#capture)
  - [Set Values](#set-values)
  - [Exceptions](#exceptions)
- [Stack Traces](#stack-traces)
- [Caching](#caching)

<!-- /TOC -->

## Overview

An Objective-C method is native code, but an app doesn't call it by its address. `[defaults setObject:token forKey:@"token"]` is a call of `objc_msgSend()`, a function of the **Objective-C runtime**. It looks up the method in the class of `defaults`. There it finds the address of the method's code, the **implementation** (IMP), and jumps to it.

So a hook can change the code or the address:

|                         | Frida's Interceptor                                                          | Swizzling                                                          |
| ----------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Changes                 | The first instructions of the code, as in a [native hook](./native.md)       | The address, which then leads to a function of frooky              |
| Works                   | Where Frida can change code: in the iOS Simulator and on a jailbroken iPhone | Also on an iPhone without a jailbreak, as the address is only data |
| Records                 | Every call of the code, also through another method with the same code       | Only the calls through this method                                 |
| Checks a `callerFilter` | In C if [possible](#which-listener-a-method-gets), otherwise in JavaScript   | In JavaScript                                                      |

frooky uses the Interceptor where it works, and [swizzling](#swizzling) elsewhere.

It finds classes and methods with [frida-objc-bridge](https://github.com/frida/frida-objc-bridge), and works around a bug of this bridge in the [list of all classes](#resolve-the-class). In two other places, the bridge works as designed, but frooky needs more: [type encodings with names](#resolve-the-method), and [messages that take less time](#objects).

**Sources:**

- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts) (finds the methods, hooks them and records the calls), [`objcSwizzle.ts`](../../frooky/agent/src/ios/objc/hook/objcSwizzle.ts) (swizzling)
- [`objcBridgeWorkarounds.ts`](../../frooky/agent/src/ios/objc/objcBridgeWorkarounds.ts) (the workarounds, each with a proposal for a pull request)
- [`objcHookKind.ts`](../../frooky/agent/src/ios/objc/objcHookKind.ts), [`inputObjcHookCollection.ts`](../../frooky/agent/src/shared/input/inputObjcHookCollection.ts) (what a hook file can declare)

## Life of a Hook

```mermaid
flowchart LR
    name(["a class name"]) --> known{"does the runtime<br/>have the class?"}
    pattern(["a pattern"]) --> match{"does a loaded<br/>class match?"}
    known -->|yes| method{"does the class<br/>have the method?"}
    match -->|yes| method
    known -->|no| waiting(["waiting"])
    match -->|no| waiting
    waiting -->|"a module with<br/>such a class loads"| method
    method -->|yes| abstract{"abstract class or<br/>includeSubclasses?"}
    abstract -->|no| hooked(["hooked"])
    abstract -->|yes| subclasses(["hooked, also in each<br/>subclass that has it"])
    method -->|no| declared{"does a subclass?"}
    declared -->|yes| subclasses
    declared -->|no| notFound(["not found"])
```

### Resolve the Class

The class of a hook may only load later. So frooky looks right away, and [again](./README.md#resolutions-right-away-or-later) each time the runtime has [registered the classes](./README.md#ios-no-targetready) of a new module, i.e. of a framework or another library.

For a name such as `NSUserDefaults`, frooky asks the runtime for this one class. For a pattern such as `MyApp*Controller`, a [protocol](../hook-declaration.md#objective-c-protocols) such as `NSURLSessionDelegate`, and for the subclasses of an [abstract class](../hook-declaration.md#interfaces-and-abstract-classes) such as `NSArray` or with [`includeSubclasses`](../hook-declaration.md#includesubclasses), it has to go through all classes:

- **The names of all classes** come from the runtime itself (`objc_getClassList()`). `ObjC.enumerateLoadedClasses()` of the bridge leaves out many classes of iOS: it looks for the module of a class by the address of its name, and skips a class without one. In the dyld shared cache, which has all libraries of iOS, many names are in a part that belongs to no module (`__OBJC_RO`).
- **The names in a new module** come from the runtime too, by the address of the module (`objc_copyClassNamesForImageHeader()`). `objc_copyClassNamesForImage()` takes a path instead, and first looks up the paths of all modules, which takes much longer.
- **Subclasses:** frooky reads the superclass of every class, and builds an index for the other direction, from a class to its subclasses. [C code](./runtime.md#compiled-c-code) does this if possible. In a new module, frooky only looks at the superclasses of its own classes, as a framework can load more than 100 other modules.
  - **On an iPhone without a jailbreak,** reading all classes in JavaScript takes long. So for an abstract class, frooky asks the runtime for the subclasses in each library (`objc_enumerateClasses()`, since iOS 16), and looks at the classes that are in use, as Swift creates some while the app runs. From the ninth abstract class on, the index takes less time, so frooky builds it. It also does with `includeSubclasses`, as only the index has the generic classes of Swift that nothing has used yet.
- **Protocols:** a class only says which protocols it declares itself (`class_conformsToProtocol()`). frooky asks each class, and adds the subclasses of those that do. A class can have the name of a protocol, as the runtime keeps them apart. For example, `NSURLSessionDelegate` is also a private class of the framework `NetworkServiceProxy`. So frooky looks for both.
- **Abstract classes:** the runtime doesn't mark them, and `NSArray` even has code for `-objectAtIndex:`, which only throws an exception. But such a class has its own `+allocWithZone:`, with which iOS gives the app an object of a private subclass. So frooky treats every class of iOS with an own `alloc` as abstract ([`objcAbstractClasses.ts`](../../frooky/agent/src/ios/objc/objcAbstractClasses.ts)). In a class of the app, it is mostly there for a singleton, and doesn't count.
  - **Some classes have it for another reason,** e.g. `CALayer`. A hook on them then also gets what the subclasses override.
  - **Some don't have it,** e.g. `UIPasteboard`, and need `includeSubclasses: true`.
  - **frooky doesn't call `alloc` to be sure.** For some classes, e.g. `NSJSONSerialization`, this throws an exception that ends the app.
  - **A list of names would never be complete.** Apple's documentation alone calls more than 100 other classes abstract.
- **The classes aren't initialized.** The runtime calls `+initialize` before a class gets its first message, and `class_getInstanceMethod()` sends one if a class doesn't have the method, so that the class can add it. Some classes of iOS end the app then, e.g. `LPLinkHTMLTextGenerator`. So frooky reads the lists of methods instead. It only asks a class that the hook file names, as e.g. Core Data adds some methods when they are first needed.
- **The classes of observed objects are left out.** If the app observes an object of the class `Session` (Key-Value Observing), iOS creates the subclass `NSKVONotifying_Session` for it. All such classes share the same setters, so a hook on them would also record the calls of other classes. They call the setters of `Session`, where a hook records these calls anyway.

**Sources:**

- [`typeLookup.ts`](../../frooky/agent/src/ios/typeLookup.ts) (looks right away and later), [`loadedClasses.ts`](../../frooky/agent/src/ios/loadedClasses.ts) (notices new classes)
- [`objcBridgeWorkarounds.ts`](../../frooky/agent/src/ios/objc/objcBridgeWorkarounds.ts) (the names of all classes), [`objcClasses.ts`](../../frooky/agent/src/ios/objc/objcClasses.ts) (those in a module), [`objcSubclasses.ts`](../../frooky/agent/src/ios/objc/objcSubclasses.ts) (the index), [`objcProtocols.ts`](../../frooky/agent/src/ios/objc/objcProtocols.ts) (which classes implement a protocol)

### Resolve the Method

A hook file only has to name a method, but frooky also needs the types of its arguments. The runtime keeps them for every method, as its **type encoding**. For `-[NSUserDefaults setInteger:forKey:]`, this is `v32@0:8q16@24`:

| Part  | Stands for                    | Type        | Register |
| ----- | ----------------------------- | ----------- | -------- |
| `v32` | The return value              | `void`      | -        |
| `@0`  | `self`                        | `id`        | `x0`     |
| `:8`  | `_cmd`, the selector          | `SEL`       | `x1`     |
| `q16` | The first declared parameter  | `long long` | `x2`     |
| `@24` | The second declared parameter | `id`        | `x3`     |

The numbers are a size and offsets, which frooky doesn't need. The letters are enough to read each argument, so a hook needs no `params`. But the encoding lacks names: an `NSInteger` is only a `long long`, and every object an `id`. `params` add the names of the types and of the parameters:

```yaml
objcClass: NSUserDefaults
hooks:
  - method: "-setInteger:forKey:"
    params:
      - [NSInteger, value]
      - [NSString *, defaultName]
```

- **A declared type only says how a value is decoded, not where it is.** If a hook file has an `int` for a `double`, frooky still reads the floating-point register, as the type encoding says. It decodes the bits as an `int`, and warns.
- **frooky parses the encoding itself.** The parser of the bridge is private, and only gives the types that Frida needs for a call. frooky also needs the names of classes and structs, and the offsets of fields. And it has to recognize the types that it [can't pass on](#when-frooky-swizzles).
- **An inherited method** has its code in a superclass. If the hook file names a class that only inherits it, frooky hooks this code, and checks the class of the object in every call, see [Inherited Methods](../hook-declaration.md#inherited-methods). If several classes of a pattern inherit it, they share one hook.
- **A subclass that has the method itself** runs its own code, so a hook on the named class doesn't see these calls. Only for an [abstract class](../hook-declaration.md#interfaces-and-abstract-classes) and with `includeSubclasses`, the subclass gets a hook too. If its method calls `super`, both hooks see the call, and only the outer one records it.
- **A method that only subclasses have:** a class can declare a method in its header and leave the code to its subclasses. The runtime doesn't know of it, so if the named class doesn't have the method, frooky looks for the exact name in the subclasses.

**A warning comes after the installation of the hooks,** if several methods of a class have [the same code](../hook-declaration.md#limits-of-objective-c-hooks). The Interceptor changes this code, so the hook of one of them records the calls of all. A swizzled method doesn't have this problem. frooky doesn't look for such methods in other classes.

**Sources:**

- [`objcMethodResolver.ts`](../../frooky/agent/src/ios/objc/hook/objcMethodResolver.ts) (which methods a hook covers), [`objcClassMethods.ts`](../../frooky/agent/src/ios/objc/objcClassMethods.ts) (those of a class)
- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts) (`createHook()`), [`objcBridgeWorkarounds.ts`](../../frooky/agent/src/ios/objc/objcBridgeWorkarounds.ts) (the parser)
- [`objcMethodImplementations.ts`](../../frooky/agent/src/ios/objc/objcMethodImplementations.ts) (the warning)

### Install the Hook

What is the same in every call is worked out once, when the hook is installed: where each argument is, its decoder, the filters, and what [`set`](#set-values) writes.

The first hook on a method decides between the Interceptor and swizzling, and [all others](./README.md#several-hooks-on-one-method-or-function) use the same. [Keeping Hooks Current](./README.md#keeping-hooks-current) says what happens when a hook is removed.

**Source:** [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts) (`install()`)

### Swizzling

On an iPhone without a jailbreak, iOS ends an app that changes its code, see [frooky on iOS](../ios.md#why-an-iphone-without-a-jailbreak-is-different). But a class is data, which the app may change.

A class has an entry for each of its methods, with the name, the type encoding and the address of the code. frooky replaces this address with that of its own function, a `NativeCallback` of Frida. This is called swizzling:

```mermaid
sequenceDiagram
    participant app as Code of the app
    participant rt as objc_msgSend()
    participant own as Function of frooky
    participant code as Code of the method
    app->>rt: [NSString stringWithUTF8String:text]
    rt->>rt: looks up the method: its address<br/>is the one of frooky's function
    rt->>own: jumps there
    own->>own: checks the callerFilter,<br/>decodes the arguments
    own->>code: calls the original code
    code-->>own: returns
    own->>own: decodes the return value
    own-->>app: returns
```

A subclass that inherits the method has no entry of its own, so calls on its objects get to frooky too.

#### When frooky Swizzles

Frida doesn't say in advance whether it can change the code of a method. With Gadget, `Process.codeSigningPolicy` only repeats the setting `code_signing` of its config. Its default `optional` can stand for a jailbroken iPhone, for one with a debugger, or for a wrong config. So frooky tries it. For the first hook on a method, the first row that fits decides:

| Case                                                                         | Hooked with                               |
| ---------------------------------------------------------------------------- | ----------------------------------------- |
| The method can't be swizzled, see below                                      | The Interceptor                           |
| `code_signing` is `required`, as it must be on an iPhone without a jailbreak | Swizzling, also in the app's own classes  |
| The Interceptor has failed before in the same module                         | Swizzling                                 |
| Any other method                                                             | The Interceptor, or swizzling if it fails |

With `-vv`, the log gives the reason, e.g. `+[NSString stringWithUTF8String:]: swizzled, as code signing is required, where the Interceptor is unavailable`.

- **Can't be swizzled:** a method that takes or returns a union, a bit field, a vector or a C++ class by value, or takes [certain structs](#the-swizzle). frooky's function can't pass these values on.
- **With `required`,** such a method of iOS gets no hook, but a warning: the Interceptor would attach without an error, but never see a call. One of the app needs [`gum-graft`](../ios.md#frida-gadget-with-gum-graft), like a native function.
- **Not detected:** a wrong config, i.e. `optional` on an iPhone without a jailbreak and without a debugger. Changing the code seems to work, but the app ends as soon as this code runs, see [What Crashes the App](../ios.md#what-crashes-the-app).
- **Tests:** the agent tests also force swizzling in the Simulator, where the Interceptor works. [frooky on iOS](../ios.md) says which other setups are tested.

#### The Swizzle

frooky's function has to pass on the arguments exactly as it gets them. Otherwise, the method gets wrong values, and the app may crash. So frooky builds this function from the type encoding, never from the `params` of a hook file, which can be wrong. A register is passed on as a whole. Other arguments need more:

- **On the stack,** iOS packs the arguments: an `int` only takes 4 bytes there. frooky passes it on with this size, or the arguments after it would move.
- **A struct by value** is described by its fields, e.g. a `CGSize` by two `double`. From this, libffi, with which Frida calls functions, knows the registers.
- **A small struct on the stack can't be passed on:** if all of its fields are smaller than 8 bytes, libffi puts it in another place than Clang, Apple's compiler. Only structs of 1 to 4 `float` are the same in both.
- **Variable arguments,** e.g. those of `+[NSString stringWithFormat:]`, aren't in the type encoding. The method finds them on the stack by its frame pointer. If the first 4 KB of its code have an instruction for this, e.g. `add x8, x29, #16`, frooky's function also passes on the next 64 values on the stack. So a hooked method gets [at most 64](../hook-declaration.md#limits-of-objective-c-hooks) of them. This takes a few microseconds per call.

**To change the address,** frooky uses `class_replaceMethod()`. `objc_msgSend()` has a cache for each class, with the methods that it has looked up. `class_replaceMethod()` only clears the caches of the class and its subclasses. `method_setImplementation()` doesn't know the class, so it clears those of all classes, which takes long.

**To unhook the method,** frooky puts the old address back. But a thread can still be in frooky's function, e.g. while the original code waits for the network, and will return through it. Without this function, the app would crash then. So frooky keeps it until no call is in it, and none has left it for 1 s, also when frooky [detaches](./runtime.md#detaching).

**Sources:**

- [`objcSwizzle.ts`](../../frooky/agent/src/ios/objc/hook/objcSwizzle.ts) (frooky's function and the types that it passes on), [`retiredCalls.ts`](../../frooky/agent/src/shared/hook/retiredCalls.ts) (how long it is kept)
- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts) (`addHook()` decides between the two)

### Timing

On iOS, no hook waits for a `targetReady`. The classes of the app's main binary and of the frameworks that it links exist when frooky loads the hook file, so they are hooked right away. [iOS](./README.md#ios-no-targetready) explains when the classes of a later module are hooked, and which calls are missed.

## Filters

### Caller Filters

As in a [native hook](./native.md#caller-filters), a `callerFilter` compares the module at the return address of the call. This also works for a method, as `objc_msgSend()` doesn't call it, but jumps to it. For example, if `MyApp` sends `setObject:forKey:` to an `NSUserDefaults`, the return address is in the code of `MyApp`, and not in `objc_msgSend()`.

- **With the Interceptor,** C code checks the address if possible. A dropped call then never gets into JavaScript, which matters for a method that is called as often as `-[NSString length]`.
- **In a swizzled method,** frooky's function checks its own return address in JavaScript, before it decodes anything. [Dropped Calls](../performance.md#dropped-calls) has the times of both.

#### Which Listener a Method Gets

The code that Frida calls for a hooked method is its listener. This is either the C code or JavaScript, by the [same rules](./native.md#which-listener-a-function-gets) as for a native function. For example, the C code is only used if all hooks of the method have a `callerFilter`, and none records stack traces. Two things are special:

- **`float` and `double` values** are no problem, as frooky only supports iOS on ARM64. There, the C code passes the floating-point registers on.
- **`self` and `_cmd` count** among the 16 arguments that the C code passes on at most.

**Sources:** [`functionListeners.ts`](../../frooky/agent/src/shared/gum/functionListeners.ts) (which listener a method gets), [`nativeFilteredListener.ts`](../../frooky/agent/src/shared/gum/nativeFilteredListener.ts) (the C code), [`nativeCallerFilter.ts`](../../frooky/agent/src/shared/gum/nativeCallerFilter.ts) (the addresses of the modules)

### Argument Filters

`argFilter` and `returnFilter` work as in every other hook, see [Argument and Return Filters](./README.md#argument-and-return-filters). Unlike for Java and native hooks, there are no blocked methods.

## Decoders

An Objective-C hook has the C values of a [native hook](./native.md#decoders), and in addition [objects](#objects) and [structs that are passed by value](#structs). The types of all values come from the type encoding or, if the hook file has them, from `params`. [Decoders for Objective-C Hooks](../decoders/objc.md) says what the event shows for each type.

**A name that frooky doesn't know** can stand for a number, e.g. an enum of the app, or for an object, e.g. `NSNotificationName`. The type encoding says which it is. With an `id` there, frooky decodes the object. Otherwise, the event shows the bits of the value in hex.

**Sources:**

- [`objcTypes.ts`](../../frooky/agent/src/ios/objc/objcTypes.ts) (what a type stands for)
- [`objcDecoderResolver.ts`](../../frooky/agent/src/ios/objc/decoders/framework/objcDecoderResolver.ts) (chooses the decoder, see [Decoders](./decoders.md)), [`iosNativeRegistry.ts`](../../frooky/agent/src/ios/native/decoders/framework/iosNativeRegistry.ts) (the names of C)

### Structs

Most structs that are passed by value have no address. Their fields are in registers or on the stack. In a swizzled method, Frida reads them there. With the Interceptor, frooky has to know the place itself. For example, `-[NSString substringWithRange:]` takes an `NSRange`, whose type encoding is `{_NSRange=QQ}`:

1. **The layout** follows from the types of the fields. `QQ` are two integers of 8 bytes, at the offsets 0 and 8.
2. **The names of the fields** aren't in the encoding. frooky has them for common structs, here `location` and `length`, and a hook file can [declare others](../decoders/objc.md#structs).
3. **The place** follows from [Apple's calling convention](https://developer.apple.com/documentation/xcode/writing-arm64-code-for-apple-platforms), here the registers `x2` and `x3`:

| Struct                                 | As an argument                                                              | As a return value                                      |
| -------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------ |
| Only 1 to 4 `float` or 1 to 4 `double` | One floating-point register for each, or on the stack if they don't all fit | In `s0` to `s3` or `d0` to `d3`                        |
| Any other, up to 16 bytes              | One or two general-purpose registers, or on the stack if it doesn't fit     | In `x0` and `x1`                                       |
| Any other, larger                      | The address of a copy, passed like a pointer                                | In memory, whose address the caller has passed in `x8` |

**A union, a bit field, a vector and a C++ class** can't be decoded, as the encoding doesn't say where they are. For a vector, it has no fields. For a C++ class, it doesn't say whether there is a copy constructor or a destructor, with which only the address is passed. The arguments after such a value aren't decoded either, as their place depends on it.

**Sources:** [`objcBridgeWorkarounds.ts`](../../frooky/agent/src/ios/objc/objcBridgeWorkarounds.ts) (the layout), [`objcStructs.ts`](../../frooky/agent/src/ios/objc/objcStructs.ts) (`planArgPlaces()`, where each argument is)

### Objects

The declared type of an object says little. It is `id`, or a public class such as `NSString`, while the object is of a private subclass, e.g. `__NSCFString`. So frooky takes the class from the object itself, and goes up through its superclasses.

The first one that is in the [registry](./decoders.md#registries), here `NSString`, says how to read the object. The event names this class if it isn't the declared one.

- **If none is in the registry,** the event has the first name that isn't private, e.g. `NSNotification` for `NSConcreteNotification`.
- **A Swift class** that is nested, private or generic only has a mangled name in the runtime, e.g. `_TtCV5MyApp7WebView11Coordinator`. If it belongs to the app, the event has its name in Swift, `MyApp.WebView.Coordinator`. One of iOS counts as private, so the event names a superclass.
- **An `NSNumber`** can be a boolean, an integer or a floating-point number. Its `objCType` says which. `YES` and `NO` have a class of their own, `__NSCFBoolean`.

To read an object, frooky sends it messages, e.g. `length` and `UTF8String` for a text. The bridge looks up the methods again for every new `ObjC.Object`, and a hook gets new objects in every call. So frooky calls `objc_msgSend()` itself, which takes a fraction of the time.

#### Check the Address

A value that is declared as an object may be none: the type in the hook file can be wrong, or a method hasn't written to its `NSError **`. On an iPhone, the pointer from an object to its class is signed. Asking the runtime for the class of anything else can end the app. So frooky first looks at the memory itself:

1. **It follows the pointers.** An object points to its class, the class to its metaclass, and this one to the metaclass of a root class such as `NSObject`, which points to itself. Other memory doesn't lead there.
2. **It asks the allocator.** A freed object can still look like one. So for an address in a field or behind a pointer, frooky also checks whether the memory is still in use. A constant such as `@"text"` isn't allocated, but is in a module.

Anything else is shown as an address.

#### Avoid Code of the App

On its own, frooky runs [no code of the app](../decoders/README.md#what-is-a-decoder) to decode a value, except a `-description`, which by convention only returns a text. In Objective-C, frooky has to check this: an app can override a method of iOS in a subclass, add it in a category, or replace it at runtime.

For example, a [`UITextField`](../decoders/objc.md#text-fields) is decoded by its getters, such as `-text`. With the first object of each class, frooky looks up where the code of these methods is, and of those that UIKit then calls on the object itself. If the code of one is in the app, frooky shows the `-description` instead.

- **Code in no module** counts as code of the app, as it was created at runtime. So does a method made from a block (`imp_implementationWithBlock()`): its code is in a library of iOS, but calls a block of the app. If frooky has swizzled a method, its original code counts.
- **A collection class of the app,** e.g. a subclass of `NSArray`, has to return its elements itself. So frooky doesn't show it by its elements, unless the hook file asks for that.

#### Show the Fields

An object that only has the `-description` of `NSObject` is [shown by its fields](../decoders/objc.md#objects-and-fields), i.e. by its instance variables. The runtime has their types and offsets, so frooky reads them like the fields of a struct.

- **A field that is declared in Swift** has no type encoding. frooky takes its type from the metadata of the Swift class, and decodes it as in a [Swift hook](./swift.md#decoders).
- **A Swift class that doesn't extend `NSObject`** always has a `-description`, but it can be only the name of the class. So frooky asks the Swift runtime whether the class has a text of its own, as a `CustomStringConvertible` or `CustomDebugStringConvertible`. If not, it shows the fields.

#### Call Methods

With [`decoder: call`](../decoders/named-decoders.md#call-call-methods-of-an-object), a hook file names the methods to call. Their type encoding says how to read what they return. If there is a property with the same name, it also says of which class a returned object is.

- **Some methods aren't in the class.** A `UITextField` passes `-isSecureTextEntry` on to another object, so its class has no such method, and no types for it. frooky takes them from the protocols that the class adopts, here `UITextInputTraits`. A method of a protocol can be optional, and calling a missing one throws an exception. So frooky first asks each object with `-respondsToSelector:`.
- **Methods that manage memory,** e.g. `release` or `init`, are never called, as they would free or reset the object of the app.
- **A pattern only selects properties.** The name of another method, e.g. `invalidate`, doesn't say whether it only returns a value.

**Sources:**

- [`objcRegistry.ts`](../../frooky/agent/src/ios/objc/decoders/framework/objcRegistry.ts) (the classes that frooky knows), [`objcDecodingRules.ts`](../../frooky/agent/src/ios/objc/decoders/framework/objcDecodingRules.ts) (all others)
- [`objcClassInfo.ts`](../../frooky/agent/src/ios/objc/decoders/helpers/objcClassInfo.ts) (the class of an object, and whether it is one), [`objcObjects.ts`](../../frooky/agent/src/ios/objc/decoders/helpers/objcObjects.ts) (its name in the event), [`objcValues.ts`](../../frooky/agent/src/ios/objc/decoders/helpers/objcValues.ts) (reads texts, bytes, numbers and collections)
- [`objcAppCode.ts`](../../frooky/agent/src/ios/objc/decoders/helpers/objcAppCode.ts) (code of the app), [`objcTextInputDecoder.ts`](../../frooky/agent/src/ios/objc/decoders/objcTextInputDecoder.ts) (text fields)
- [`objcFields.ts`](../../frooky/agent/src/ios/objc/decoders/helpers/objcFields.ts), [`swiftDecoderResolver.ts`](../../frooky/agent/src/ios/swift/decoders/framework/swiftDecoderResolver.ts) (fields), [`objcMethods.ts`](../../frooky/agent/src/ios/objc/decoders/helpers/objcMethods.ts) (`decoder: call`)

## Capture

A recorded call goes through the [same steps](./events.md#capture-an-event) as in every other hook. With the Interceptor, frooky takes each argument from its register or from the stack, as in a [native hook](./native.md#capture). In a swizzled method, Frida does this and passes them to frooky's function.

**Every call is recorded when it ends,** also of a method that returns nothing. Only then does frooky know whether the method threw an [exception](#exceptions).

**Sources:** [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts) (`createCallbacks()` has what runs in a call), [`nativeFloatArgs.ts`](../../frooky/agent/src/shared/gum/nativeFloatArgs.ts) (reads and writes registers and the stack), [`objcHookEvent.ts`](../../frooky/agent/src/ios/objc/hook/objcHookEvent.ts) (the event)

### Set Values

[Set Values](./README.md#set-values) explains a [`set`](../set-values.md) for all kinds of hooks: how the new value gets into the call, how long it lives, and who releases it.

In Objective-C, a new object also has to be of the declared class. frooky checks this when it installs the hook. For a text that the app wants to change, this isn't enough: the private class of an `NSString` can inherit from `NSMutableString`, and still throw an exception when the app changes the text. So for an `NSMutableString *`, frooky always makes a copy that can be changed.

**Sources:** [`objcSetValue.ts`](../../frooky/agent/src/ios/objc/hook/objcSetValue.ts) (builds the values), [`objcValueChanges.ts`](../../frooky/agent/src/ios/objc/hook/objcValueChanges.ts) (what a hook changes)

### Exceptions

An exception that leaves a method ends the call, but nothing tells frooky: `onLeave` of the Interceptor doesn't run then, nor does the rest of frooky's function in a swizzled method. So frooky keeps a list of all running calls of hooked methods with their stack pointers, and finds out itself which ones have ended.

For example, `-[Login submit]` calls `-[Session open]`, which throws, and catches the exception. Both are hooked:

1. **The exception is thrown.** Both calls are still on the stack, and frooky marks them. It also reads the exception and the `out` parameters, as their memory can be gone later.
2. **`-[Login submit]` catches it.** The stack grows down, and the thread is now above `-[Session open]` on it. So this call has ended, and its event has the `exception`. frooky compares the stack pointers when the thread calls or leaves a hooked method, and otherwise every 10 ms for up to 1 s.
3. **`-[Login submit]` returns.** So the exception hasn't left it. It loses its mark, and its event has no `exception`.

How frooky learns of the exception depends on whether it can hook functions of iOS:

| The exception is                      | With the Interceptor                               | On an iPhone without a jailbreak                                                                                                               |
| ------------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Thrown                                | A hook on `__cxa_throw()`, for Objective-C and C++ | [`objc_setExceptionPreprocessor()`](https://github.com/apple-oss-distributions/objc4/blob/main/runtime/objc-exception.h), only for Objective-C |
| Caught                                | A hook on `__cxa_begin_catch()`                    | Not noticed                                                                                                                                    |
| Thrown again, e.g. after a `@finally` | A hook on `__cxa_rethrow()`                        | Not noticed                                                                                                                                    |

- **A method with the `@catch`** returns without `onLeave` too if it is hooked with the Interceptor: to unwind the stack, Frida gives the frames their original return addresses back. frooky records such a call once it has ended, but without a return value.
- **When frooky stops,** it also records the calls that the exception is still about to leave. On an iPhone without a jailbreak, it doesn't know which call catches the exception, so it only records those that have ended.
- **An app only has one preprocessor for exceptions,** and Foundation has already set its own. So the one of frooky also calls Foundation's, which frooky puts back when it stops. If the app has set another one meanwhile, frooky can't do that, and warns that a later exception can crash the app.

**In a swizzled method, the exception also skips code of Frida.** Without a workaround, this has two effects:

- **Frida never unloads the agent,** as it waits for the end of all callbacks and doesn't learn that this one has ended. So frooky reports the end itself (`Script.unpin()`).
- **Frida handles a later crash of the thread** as if the original code still ran, in a part of the stack that no longer exists. So frooky calls this code with `exceptions: "propagate"`, which leaves crashes to the app.

[Native hooks](./native.md#c-exceptions-on-android) use the same list of running calls.

**Sources:** [`unwoundCalls.ts`](../../frooky/agent/src/shared/hook/unwoundCalls.ts) (the running calls), [`iosExceptions.ts`](../../frooky/agent/src/ios/iosExceptions.ts) (notices the exceptions)

## Stack Traces

With `nativeStackTrace: true`, frooky walks the stack from the registers of the call, as in a [native hook](./native.md#how-native-stack-traces-are-captured), except in an [unsafe call](./native.md#unsafe-calls). In a swizzled method, two things are special:

- **The start:** frooky starts at the registers of its own function, and Frida leaves out the frames of this callback. So the first frame is the caller of the method. If several hooks of the method record a stack trace, frooky walks the stack once for all of them.
- **A caller that is swizzled too:** frames of Frida and its JavaScript engine are then between this caller and its own caller:

```text
-[Session token]     the hooked method, which isn't in the stack trace
-[Session load]      its caller, which is swizzled too
...                  frames of Frida and its JavaScript engine
-[Login submit]      the caller of -[Session load]
```

frooky recognizes these frames, as they are in no loaded module: Frida hides its own. It leaves them out, and goes on from the registers of the function that replaces `-[Session load]`, which it keeps while the method runs.

To find this function, frooky follows the chain of frames on the stack, so it never takes one of another thread. Native and Swift hooks do the same.

**Sources:** [`nativeStackTrace.ts`](../../frooky/agent/src/shared/gum/nativeStackTrace.ts) (`swizzledStackFrames()`), [`iosStackTrace.ts`](../../frooky/agent/src/ios/iosStackTrace.ts)

## Caching

Besides the [shared caches](./README.md#caching), frooky keeps:

| What                                                                                                     | Until                                              |
| -------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| The names of all classes, and the index of subclasses                                                    | The number of classes or of loaded modules changes |
| The function that replaces a swizzled method                                                             | Its last hook is removed, and no thread is in it   |
| The superclasses and the name of each class of which it has seen an object, and how its objects are read | frooky stops                                       |
| The properties of a protocol, for `decoder: call`                                                        | frooky stops                                       |

**Sources:** in the order of the table, [`objcBridgeWorkarounds.ts`](../../frooky/agent/src/ios/objc/objcBridgeWorkarounds.ts) and [`objcSubclasses.ts`](../../frooky/agent/src/ios/objc/objcSubclasses.ts), [`objcSwizzle.ts`](../../frooky/agent/src/ios/objc/hook/objcSwizzle.ts), [`objcClassInfo.ts`](../../frooky/agent/src/ios/objc/decoders/helpers/objcClassInfo.ts) and [`objcObjects.ts`](../../frooky/agent/src/ios/objc/decoders/helpers/objcObjects.ts), [`objcMethods.ts`](../../frooky/agent/src/ios/objc/decoders/helpers/objcMethods.ts)
