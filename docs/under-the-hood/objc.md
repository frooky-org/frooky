# Under the Hood: Objective-C Hooks (iOS)

How frooky hooks methods of Objective-C classes (`objcClass:` collections) on iOS. What all hook kinds share is in [Under the Hood](./README.md), [Decoders](./decoders.md), [Events](./events.md) and [Scripts and Runtimes](./runtime.md). How to write Objective-C hooks is in [Objective-C Hook Declaration](../objc-hook-declaration.md).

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
- [Capture](#capture)
  - [Exceptions](#exceptions)
- [Stack Traces](#stack-traces)
- [Caching](#caching)

<!-- /TOC -->

## Overview

`ObjcHookManager` resolves and installs Objective-C hooks. It uses [frida-objc-bridge](https://github.com/frida/frida-objc-bridge) to look up classes and methods and to read objects, but not to hook: an Objective-C method is native code, its **implementation** (IMP), which frooky hooks like a native function.

An Objective-C hook declaration names a class (or a class pattern) and a method (or a selector pattern). It installs one hook per implementation it resolves to, e.g. one for `-init` and one for `+init` if the declaration doesn't say which.

frooky hooks an implementation in one of two ways:

- **Interceptor:** Frida's Interceptor patches the implementation's code, with one listener per implementation for all its hooks (`FunctionListeners`, see [Several Hooks on One Method or Function](./README.md#several-hooks-on-one-method-or-function)). Used wherever it can patch the implementation: the app's own classes, and on a jailbroken device or in the iOS Simulator also Apple's frameworks.
- **Swizzling:** frooky points the method at a `NativeCallback` of its own, which calls the original implementation (`class_replaceMethod()`). Used where the Interceptor can't patch the code, e.g. Apple's frameworks in the dyld shared cache with Frida Gadget on a device that isn't jailbroken, see [Swizzling](#swizzling).

The Interceptor records more: methods of other classes that share the implementation are recorded too. It can also check a `callerFilter` in native code, see [Which Listener a Method Gets](#which-listener-a-method-gets). frooky logs at debug level which one each implementation got and why (`frooky -vv`), e.g. `+[NSString stringWithUTF8String:]: swizzled, as the Interceptor can't patch its implementation: ...`.

[`objcBridgeWorkarounds.ts`](../../frooky/agent/src/ios/objc/objcBridgeWorkarounds.ts) has what only a change of frida-objc-bridge can really solve. Each of its sections has a proposal for a pull request:

- **A bug:** `ObjC.enumerateLoadedClasses()` leaves out classes.
- **Two things that are no bugs, but where frooky needs more:** type encodings with names and offsets, and sending messages in less time. Reading an `NSString` takes 0.7 µs instead of 46.9 µs on an iPhone (69×).

The types of a method's arguments come from its **type encoding**, e.g. `v32@0:8@16q24`, which the runtime keeps for every method. The decoders read the argument registers themselves, by these types, see [Decoders](#decoders).

**Sources:**

- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts)
- [`objcSwizzle.ts`](../../frooky/agent/src/ios/objc/hook/objcSwizzle.ts)
- [`objcHookKind.ts`](../../frooky/agent/src/ios/objc/objcHookKind.ts), [`inputObjcHookCollection.ts`](../../frooky/agent/src/shared/input/inputObjcHookCollection.ts)

## Life of a Hook

```mermaid
flowchart LR
    decl(( )) -->|class| loaded{"registered in the<br/>Objective-C runtime?"}
    loaded -->|yes| found(["found"])
    loaded -->|no| wait(["waiting"])
    wait -->|"a module loads<br/>that has it"| found
    pat(( )) -->|"pattern or<br/>includeSubclasses"| match["match the loaded classes,<br/>then those of each module<br/>that loads"]
    match -->|a match| found
    match -->|no match| wait
    found --> m["the methods the class<br/>implements itself"]
    m -->|exists| hooks(["one hook per<br/>implementation"])
    m -->|missing| nf(["not found"])
```

### Resolve the Class

`ObjcHookManager.resolveHooks()` looks each class up once, for [all declarations that name it](./README.md#resolutions-right-away-or-later) with the same `includeSubclasses`. `lookUpTypes()` looks right away and, if needed, again whenever a module loads (see [iOS](./README.md#ios-no-targetready)):

- **A class name**, e.g. `NSUserDefaults`, is looked up in the runtime with `ObjC.classes[name]`. If it isn't registered, the declaration is `waiting` until a module load brings it. A class registered at run time without a module load, e.g. with `objc_allocateClassPair()`, isn't found until the next module load.
- **A class pattern**, e.g. `MyApp*Controller`, is matched against the names of all registered classes, and for the rest of the session against those of the classes that load later. The hooks of later matches are added to the same declaration.
- **`includeSubclasses: true`** adds every loaded subclass of the class, direct or not, including subclasses registered at run time (`loadedSubclasses()`). It keeps looking on module loads like a pattern, so subclasses that load later are hooked too.

Where the names for a pattern come from:

- **Registered classes:** `objc_getClassList()` via `loadedObjcClassNames()`, listed once per resolution pass and shared by all patterns of the hook file. `ObjC.enumerateLoadedClassesSync()` isn't used, because it leaves out classes of the dyld shared cache whose names are in no module (`__OBJC_RO`).
- **On each module load:** the classes of the newly loaded images, with `objc_copyImageNames()` and `objc_copyClassNamesForImage()` in `objcClassNamesInModules()`. When more than two Objective-C images load at once, `loadedObjcClassNames()` again, as each `objc_copyClassNamesForImage()` call scans the full runtime class table.

A lookup that found its class and has no pattern and no `includeSubclasses` stops: it doesn't listen to module loads any more.

**Sources:**

- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts) (`resolveHooks()`, `loadedClassesMatching()`)
- [`objcBridgeWorkarounds.ts`](../../frooky/agent/src/ios/objc/objcBridgeWorkarounds.ts) (`loadedObjcClassNames()`)
- [`objcClasses.ts`](../../frooky/agent/src/ios/objc/objcClasses.ts) (`objcClassNamesInModules()`)
- [`typeLookup.ts`](../../frooky/agent/src/ios/typeLookup.ts) (`lookUpTypes()`)
- [`loadedClasses.ts`](../../frooky/agent/src/ios/loadedClasses.ts) (`onLoaded()`)
- [`objcSubclasses.ts`](../../frooky/agent/src/ios/objc/objcSubclasses.ts) (`loadedSubclasses()`)

### Resolve the Method

For each class found, `resolveMethods()` finds the methods the class **implements itself**, or for the class that the hook file names, one it inherits:

1. The method is split into its kind and selector (`parseObjcMethodName()`): `- setObject:forKey:` is an instance method, `+ defaultManager` a class method, `init` either.
2. **A selector** is registered (`sel_registerName()`) and looked up as an instance method on the class and as a class method on its metaclass. The class that implements it is the last one, from the class up, for which `class_getInstanceMethod()` returns the same method (`declaringClassOf()`). The hook of an inherited method checks the class of the object on every call (`isReceiverOf()`).
3. **A selector pattern**, e.g. `set*`, is matched against the class's own methods (`$ownMethods`).
4. For each method, `resolveMethod()` reads its type encoding (`method.types`) and parses it (`parseObjcMethodEncoding()`) into a return type and the types of the explicit arguments, without `self` and `_cmd`. A method returning `void` gets no return value.

The parameters depend on the declaration:

- **Without `params`**, they are built from the types of the encoding, with the decoder settings of the declaration.
- **With `params`**, there must be one per argument, else the method is skipped with a warning. The values are then decoded as the declared types.

The hook keeps the encoded types as well (`encodedArgTypes`, `encodedReturnType`). They, not the declared ones, decide where each value is: in a floating-point register (`float`, `double`), in a general-purpose one, or on the stack once these are used up (`planMethodArgSlots()`).

If a declared type would be in the other kind of register, e.g. `int` for a `double`, frooky warns. It reads the value from the register that the encoding gives, and decodes its bits as the declared type.

The hook keeps the method's implementation (its IMP, the code) and its handle (the `Method` of the class). Two warnings say which calls a hook misses, or records in addition. frooky looks for them right after the hooks are installed (`checkLater()`), as this takes much longer than hooking a method:

- **Overriding subclasses:** loaded subclasses that implement the method again (`subclassesOverriding()`), e.g. the private subclasses of a class cluster like `NSData`. Their calls run another implementation and aren't recorded. frooky warns once per hook, for a declaration without a pattern and without `includeSubclasses`. On an iPhone without a jailbreak, listing them takes about 100 ms, as JavaScript has to do it. For more than 10 methods, e.g. of a selector pattern, it reads the method lists of the subclasses once instead of looking up each method in each subclass.
- **Shared implementations:** other methods of the class that have the hooked implementation too (`ownMethodsByImplementation()`), e.g. as the linker of a release build folds methods of the same machine code into one. The Interceptor hooks the code, so the hook records their calls too, as calls of its own method. A [swizzle](#swizzling) only replaces its own method, so frooky doesn't warn about it. Methods of other classes may share it too, but frooky doesn't look for them.

A class without the method logs `No class matching '...' implements ...`, and the declaration is `not found`.

**Sources:**

- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts) (`resolveMethods()`, `resolveMethod()`, `warnAboutOverridingSubclasses()`, `warnAboutSharedImplementations()`)
- [`objcBridgeWorkarounds.ts`](../../frooky/agent/src/ios/objc/objcBridgeWorkarounds.ts) (`parseObjcMethodEncoding()`)
- [`objcSubclasses.ts`](../../frooky/agent/src/ios/objc/objcSubclasses.ts) (`subclassesOverriding()`)
- [`objcMethodImplementations.ts`](../../frooky/agent/src/ios/objc/objcMethodImplementations.ts)

### Install the Hook

`installHooks()` installs each hook (`install()`):

1. **Prepare:** it resolves the decoders of the parameters and the return value once (see [Decoders](#decoders)), and creates a `NativeCallerFilter` if the hook has a `callerFilter`.
2. **Plan:** `createCallbacks()` builds the callbacks of the hook. They plan once where each argument is, from the encoded types (`planArgPlaces()`). The event is always recorded on leave, see [Capture](#capture).
3. **Hook:** if the method is swizzled already, it adds the hook to the method's swizzle. If the implementation has an Interceptor listener already, it adds it to the listener. The first hook of an implementation decides for the later ones: for it, frooky picks the mechanism (`addHook()`, see [When frooky Swizzles](#when-frooky-swizzles)) and logs the choice at debug level.

A hook is described as `-[Class selector]` or `+[Class selector]` in logs and the hook statistics.

Unhooking removes the hook from its listener or swizzle. The last hook of a method restores the original implementation or detaches the listener, except where code signing is `required`: there, frooky keeps the last listener, as detaching it can crash the app, see [Keeping Hooks Current](./README.md#keeping-hooks-current).

**Source:**

- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts) (`install()`, `createCallbacks()`, `unregisterHooks()`)

### Swizzling

The implementations of Apple's frameworks are in the dyld shared cache. On a device that isn't jailbroken, with Frida Gadget, the Interceptor can't patch that code. Swizzling changes the `Method` in the Objective-C runtime's writable metadata instead, which works there.

Every method is a `Method` in the runtime, `{ selector, type encoding, IMP }`, where the IMP points to its code. A message such as `[NSString stringWithUTF8String:s]` is a call of `objc_msgSend()`, which looks the selector's `Method` up in the receiver's class and jumps to its IMP.

The Interceptor patches the code that the IMP points to. A swizzle changes the IMP of the `Method` and leaves the code as it is:

**Interceptor:**

```mermaid
sequenceDiagram
    participant app as App code
    participant rt as objc_msgSend()
    participant frida as Frida trampoline
    participant code as Original code (IMP)
    app->>rt: [NSString stringWithUTF8String:s]
    rt->>rt: look up the Method (IMP unchanged)
    rt->>code: jump to the IMP
    code->>frida: patched first instructions jump away
    frida->>frida: onEnter: callerFilter on the return address,<br/>decode arguments, unsafe-context check, stack trace
    frida->>code: relocated first instructions, then the rest
    code-->>frida: return
    frida->>frida: onLeave: decode return value and out arguments
    frida-->>app: return
```

**Swizzle:**

```mermaid
sequenceDiagram
    participant app as App code
    participant rt as objc_msgSend()
    participant cb as frooky's NativeCallback
    participant code as Original code (IMP)
    app->>rt: [NSString stringWithUTF8String:s]
    rt->>rt: look up the Method (IMP = NativeCallback)
    rt->>cb: jump to the NativeCallback
    cb->>cb: callerFilter on the return address,<br/>decode arguments, unsafe-context check, stack trace
    cb->>code: call the original IMP (NativeFunction)
    code-->>cb: return (code unchanged)
    cb->>cb: decode return value and out arguments
    cb-->>app: return
```

- **Interceptor:** every call of the code runs the hook, also through another `Method` with the same IMP. Frida passes the call's CPU context and return address, so the caller filter needs no stack walk.
- **Swizzle, which calls:** only those through this `Method` run the hook, also those of subclasses that inherit it. A `Method` of another class with the same IMP still jumps to the original code, so its calls aren't recorded.
- **Swizzle, what is known of a call:** `objc_msgSend()` jumps into the `NativeCallback`, so the callback's return address is the caller's, which the caller filter needs. The CPU context is the one of the callback, see [Stack Traces](#stack-traces).

#### When frooky Swizzles

Frida has no API that tells whether the Interceptor can patch an address. Gadget's `Process.codeSigningPolicy` comes from its config (`code_signing`, default `optional`): it is `optional` on a jailbroken device and on a jailed one with a debugger attached alike, and nothing tells Gadget from frida-server. So frooky tries the Interceptor and swizzles where it fails:

1. **The method can't be swizzled:** it gets the Interceptor, see below.
2. **`Process.codeSigningPolicy` is `required`:** frooky swizzles without trying the Interceptor, also the app's own methods, as the Interceptor isn't available then.
3. **The Interceptor failed to patch another implementation of the same module before**, e.g. of the dyld shared cache's `Foundation`: frooky swizzles without trying it again.
4. **Otherwise** frooky attaches the Interceptor. If `Interceptor.attach()` throws, it swizzles the method and remembers the module.

**Methods that can't be swizzled:** Frida has to pass on every argument and the return value of the type encoding (`swizzleCallTypes()`). It can't for a union, a bit field, a vector or a C++ class by value, or for [some structs on the stack](#the-swizzle). If such a method belongs to iOS and `Process.codeSigningPolicy` is `required`, it gets no hook and a warning: attaching wouldn't fail there, but no call would be seen.

**Not detected:** a patch that succeeds but makes the app crash when the code runs, e.g. with Gadget on a jailed device without a debugger and `code_signing: optional`.

The agent tests force swizzling with `new ObjcHookManager(..., { mechanism: "swizzle" })`, so the swizzled path is tested in the iOS Simulator, where the Interceptor works.

#### The Swizzle

`ObjcSwizzler` keeps one swizzle per `Method`, for all its hooks:

1. **The callback:** it builds a `NativeCallback` with the method's signature, see below.
2. **The original:** it builds a `NativeFunction` for the original implementation with the same signature, and points the method at the callback with `class_replaceMethod()`. `method_setImplementation()` would do the same, but doesn't know the method's class and so flushes the method caches of all classes, about 2 ms per method on an iPhone.
3. **On each call**, the callback enters the re-entry guard and runs the hooks of the method, one after the other:
   - It checks the hook's `callerFilter` against its own return address.
   - A hook that passes decodes its `in` arguments, each from the raw bits of its register, by the hook's declared types.
   - If the hook records stack traces, it gets the one of the call. The first such hook checks for [unsafe calls](#stack-traces) and, if the walk is safe, walks the stack once for all hooks (`swizzledStackFrames()`).

   Then the callback calls the original implementation outside the guard, and lets each hook decode its return value and `out` arguments inside it.

4. **Unhooking:** the last hook removed restores the original implementation. Before frooky detaches, `prepareDetach()` restores every swizzled method (`restoreAll()`), and nothing is swizzled afterwards.

**The signature** comes from the method's type encoding, never from declared `params`: a declared type in another register than the real one would make the callback and the call of the original implementation pass the arguments in the wrong registers. So every hook on the method shares it, whatever its `params` declare.

- **Arguments:** `self` and `_cmd` as pointers, then one slot per argument: `float`, `double` or a pointer-sized integer (`argSlotType()`). The return type is built the same way.
- **An integer on the stack** has its own size instead (`callbackArgTypes()`), as iOS packs the arguments there and the original implementation must get them in the same place.
- **Variable arguments** (`...`) aren't in the type encoding. iOS passes them on the stack, and a method gets their address from the frame pointer, e.g. with `add x8, x29, #16`. If `takesVariableArgs()` finds such an instruction in the first 4 KB of the implementation, the callback also takes the registers that are left and the next 64 words of the stack, and passes them on as they are. That adds a few microseconds per call.
- **A struct by value:** the method is called with the exact types of its type encoding, a struct as the list of its fields (`layoutFromEncoding()`, `fridaTypeOf()`). `{CGSize=dd}` becomes `["double", "double"]`, from which libffi knows the registers. Frida gives the callback such a struct as an array, which `writeStruct()` writes back into memory for the decoder.
- **Not possible:** Frida's libffi puts a struct whose fields are all smaller than 8 bytes (except 1 to 4 `float`) on the stack in another place than Clang does. frooky doesn't swizzle a method that gets one there (`canPassOnStructs()`).

**Releasing the callback:** a restored method's callback is kept until no thread can be inside it. A thread that `objc_msgSend()` already sent to it, or that is in the original implementation, still returns through the callback, whose code is freed when the script unloads. The callback is released once no call is in it and none has left it for 1s. `prepareDetach()` waits up to 3s for that, see [Detaching](./runtime.md#detaching).

**Sources:**

- [`objcSwizzle.ts`](../../frooky/agent/src/ios/objc/hook/objcSwizzle.ts) (`swizzleCallTypes()`, `ObjcSwizzler`, `restoreAll()`)
- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts) (`addHook()`, `swizzleReason()`, `prepareDetach()`)
- [`nativeStackTrace.ts`](../../frooky/agent/src/shared/gum/nativeStackTrace.ts) (`swizzledStackFrames()`)

### Timing

iOS has no `targetReady` point, see [iOS](./README.md#ios-no-targetready) for when hooks are installed there. For Objective-C classes, that means:

- **Registered when the hook file loads:** hooked right away, before a spawned app is resumed. That covers the classes of the app's main executable and of the frameworks it links.
- **In a module that loads later:** hooked once its classes are registered, see [iOS](./README.md#ios-no-targetready). What the module does while it loads, e.g. in its `+load` methods or initializers, is missed.

## Filters

### Caller Filters

An Objective-C hook's `callerFilter` matches the module of the **direct caller**, like a native hook's, with the same `NativeCallerFilter` and its address ranges (see [Native Hooks: Caller Filters](./native.md#caller-filters)).

- **Interceptor:** the filter compares the call's return address with the ranges, before the re-entry guard and before anything is decoded. Where it can, frooky does this in native code, with the CModule listener of native hooks: a call of a hot method like `-[NSString length]` that no filter matches then never enters JavaScript. See [Which Listener a Method Gets](#which-listener-a-method-gets).
- **Swizzled:** the callback compares its own return address with the ranges, in JavaScript and before anything is decoded or any stack is walked. That address is known in every call, also in [unsafe calls](#stack-traces).

`objc_msgSend()` jumps to the implementation, so the return address is in the code that sent the message: `MyApp` is the caller of `[defaults setObject:forKey:]` in the app's code. A call through a framework method has that framework as the caller. See [Filter by Caller](../event-filters.md#filter-by-caller) for examples.

#### Which Listener a Method Gets

A method hooked with the Interceptor gets one listener for all of its hooks (`FunctionListeners`): a `NativeFilteredListener`, or a JS listener that checks each hook's filter in `enter`. The conditions, the swap when hooks are added or removed, the `Filtered` column, the debug log and what happens if the CModule can't be compiled are those of [native hooks](./native.md#which-listener-a-function-gets). What differs:

- **`float` and `double` values** don't need the JS listener, as every iOS device and Simulator that frooky supports is arm64, where `cpuContextAt()` reads them.
- **The 16 arguments** that the CModule passes on include `self` and `_cmd`.
- **Swizzled methods** aren't affected: they check the filter in their callback, see above.
- **With a custom `attach`** (`ObjcHookOptions`, in the agent tests), frooky checks the filters in JavaScript, as the `NativeFilteredListener` attaches with Frida's Interceptor itself.

The debug log (`-vv`) names the method:

```text
DEBUG  Caller filter on -[NSString length]: checked in native code
DEBUG  Caller filter on -[NSUserDefaults setObject:forKey:]: checked in JS, as a hook records stack traces
```

**Sources:**

- [`functionListeners.ts`](../../frooky/agent/src/shared/gum/functionListeners.ts) (which listener a method gets)
- [`nativeFilteredListener.ts`](../../frooky/agent/src/shared/gum/nativeFilteredListener.ts) (the CModule, `cpuContextAt()`)

### Argument Filters

`argFilter` and `returnFilter` work as for every hook kind, see [Argument and Return Filters](./README.md#argument-and-return-filters). An object declared as `id` is decoded with its class (`{ type: "NSString", value: "abc" }`), which the filter unwraps to the value. There are no blocked Objective-C methods.

## Decoders

Objective-C hooks share [the way to a decoder](./decoders.md) with all other hooks. `ObjcDecoderResolver` extends the one of [native hooks](./native.md#decoders) with the types of the method (`ObjcTypes`), from its type encoding, e.g. `id`, `NSString *`, `q` or `B`, or from `params`:

| Type of the value                                                      | Read as                                                                       |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| C, e.g. `int`, `BOOL`, `NSInteger`, `CGFloat`, `char *` or `SecKeyRef` | In a [native hook](./native.md#decoders), with the declared name in the event |
| An object, e.g. `id`, `NSString *` or `id<NSCopying>`                  | By its class at runtime, see [Objects](#objects)                              |
| A pointer to an object, e.g. `NSError **`                              | The object that it points to                                                  |
| `SEL` and `Class`                                                      | By name                                                                       |
| A block (`@?`)                                                         | A pointer, i.e. its address                                                   |
| A struct passed by value, e.g. `CGRect`                                | A struct with the layout of the type encoding, see [Structs](#structs)        |
| A union, bit field, vector or C++ class passed by value                | Not at all: `ObjcUnsupportedValue` gives `[union Value not decoded]`          |

What frooky knows about C comes from the [registry](./decoders.md#registries) of native hooks on iOS (`iosNativeRegistry.ts`):

- the names of Foundation and CoreGraphics, e.g. `BOOL` for `bool` (on arm64, `BOOL` is a C `bool`) and `CGFloat` for `double`,
- the enums of the SDK and structs,
- the objects of Core Foundation, e.g. `SecKeyRef`.

A name that frooky doesn't know, e.g. an enum of the app, is decoded as its raw value. If the type encoding has an object there, the name is one of a typedef such as `NSNotificationName`, and the value is decoded as an `id` (`isTypedefOfObject()`).

The runtime ends the app if it is asked for the class of something that is no object. So `hasClass()` first reads the class pointer itself and checks that it leads to a root class. Behind a pointer, e.g. an `NSError **`, `isObject()` also checks that the object isn't freed, as the memory may not be initialized.

**Sources:**

- [`objcClassInfo.ts`](../../frooky/agent/src/ios/objc/decoders/helpers/objcClassInfo.ts) (`hasClass()`, `isObject()`)
- [`objcDecoderResolver.ts`](../../frooky/agent/src/ios/objc/decoders/framework/objcDecoderResolver.ts)
- [`objcTypes.ts`](../../frooky/agent/src/ios/objc/objcTypes.ts) (`ObjcTypes`, `objcValueKind()`, `argSlotType()`)
- [`objcBridgeWorkarounds.ts`](../../frooky/agent/src/ios/objc/objcBridgeWorkarounds.ts) (type encodings to type names and struct layouts)

### Structs

`layoutFromEncoding()` works out the size, the alignment and the offset of each field from the type encoding, e.g. `{_NSRange=QQ}`. The fields are read at these offsets. Their names come from the structs of `iosNativeRegistry.ts`, as the encoding of a method has none.

With the Interceptor, frooky reads the registers itself, so `planArgPlaces()` follows [Apple's arm64 calling convention](https://developer.apple.com/documentation/xcode/writing-arm64-code-for-apple-platforms):

| Struct                            | Argument                                                                | Return value                                      |
| --------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------- |
| 1 to 4 `float` or 1 to 4 `double` | one floating-point register each, or all on the stack if they don't fit | `s0` to `s3` or `d0` to `d3`                      |
| any other, up to 16 bytes         | one or two general-purpose registers, or on the stack                   | `x0` and `x1`                                     |
| any other, larger                 | the address of a copy, passed like a pointer                            | at the address in `x8` when the method is entered |

frooky can't work that out for a union, a bit field, a vector or a C++ class. So the arguments after one get the `ObjcUnsupportedValue` too, e.g. `[id not decoded]`.

**Sources:**

- [`objcStructs.ts`](../../frooky/agent/src/ios/objc/objcStructs.ts) (`planArgPlaces()`, `readStructArg()`, `readReturnedStruct()`)
- [`iosNativeRegistry.ts`](../../frooky/agent/src/ios/native/decoders/framework/iosNativeRegistry.ts) (the names of the fields)

### Objects

The declared type of an object says little: it is `id`, or the public class of a class cluster while the object has a private one. So each object is decoded by its runtime class. `classInfo()` walks this class and its superclasses, once per runtime class, and finds the first Foundation class it knows. The object's type in the output is that public class, e.g. `NSString` for `__NSCFString`, `NSTaggedPointerString` or `NSPathStore2`.

The runtime only has the mangled name of a Swift class that is nested, private or generic, e.g. `_TtCV5MyApp7WebView11Coordinator`. If the class belongs to the app (`isAppClass()`), frooky shows its name in Swift, `MyApp.WebView.Coordinator` (`swiftNameOf()`). One of iOS counts as private.

frooky sends the messages for that, e.g. `length` and `UTF8String`, straight through `objc_msgSend()` (`objcMessages`), as every new `ObjC.Object` looks its methods up again. How each class is shown:

| Family                             | Output                                                                                       |
| ---------------------------------- | -------------------------------------------------------------------------------------------- |
| `NSString`                         | the text, at most `maxLength` UTF-16 code units, only that much copied out                   |
| `NSData`                           | printable UTF-8 text or hex (`byteFormat`), at most `maxLength` bytes                        |
| `NSNumber`                         | a boolean, a number, or a decimal string for a 64-bit integer beyond 2^53, by its `objCType` |
| `NSArray`, `NSOrderedSet`, `NSSet` | the elements, each decoded by its class, up to `maxItems` and `maxDepth`                     |
| `NSDictionary`                     | an object of the entries, with the text of each key, up to `maxItems` and `maxDepth`         |
| `NSURL`                            | its `absoluteString`                                                                         |
| `NSDate`                           | its time in UTC, in ISO 8601                                                                 |
| `NSNull`                           | `null`                                                                                       |
| with a `-description` of its own   | this text, at most `maxLength` characters                                                    |
| anything else                      | its fields, or its class and `objectId`                                                      |

**The class in the output:** an object of another class than the declared one has it, e.g. `{ type: "NSString", value: "abc" }` for an `id` or an `NSObject *`, while an `NSString *` is just its value. `isNamedBy()` compares the class that the event would show, so a private subclass doesn't count as another one. A class object (as opposed to an instance) is output as `{ type: "Class", value: "<name>" }`.

**Messages to the app's objects:** decoding sends e.g. `-length`, `-count` or `-description`, on the app's thread and without frooky's hooks (see [Capture an Event](./events.md#capture-an-event)). A `-description` that the app wrote is the app's code. frooky calls it all the same, as by convention it only returns a text, like Java's `toString()`.

**Getters of UIKit:** the decoders of `UITextField` and `UITextView` (`objcTextInputDecoder.ts`) name in `calls` the methods that they call, and those that UIKit then sends to the object itself. `hasAppCode()` (`objcAppCode.ts`) looks up the implementation of each, once per class. If one is in the app, in a block or in code created at runtime, `runsAppCode()` leaves the entry out. A collection that is shown by its elements has no such names: its entry is left out for a class of the app, which has to list its elements itself (`isAppClass()`).

**Objects without a `-description` of their own:** the one of `NSObject` only has the class and the address, so `hasOwnDescription()` compares the method with it. Such an object is shown by its fields instead: `fieldsOfClass()` lists the instance variables with their type encodings and offsets, and they are read like those of a struct. A field can point to an object that is freed, so `isObject()` checks it first.

**Swift in Objective-C objects:**

- **A field declared in Swift** has no type encoding. Its type is in the metadata of the class, so `swiftFieldsOf()` lists these fields and reads them as in a [Swift hook](./swift.md#decoders), except an object, which is shown as anywhere else in the hook. An object of one language can have fields of the other one, so `objcDecoderResolver.ts` and `swiftDecoderResolver.ts` import each other.
- **A class with Swift's own root class** instead of `NSObject` always has a `-description`. It only gives the name of the class, unless the class is a `CustomStringConvertible` or `CustomDebugStringConvertible`, so `hasOwnDescription()` asks the Swift runtime for that.

**`decoder: call`** sends the messages that a hook file names (`objcMethods.ts`). The type encoding of the method says how to read what it returns. If there is a property of the same name, it gives the class of a returned object. When `class_getInstanceMethod()` returns `NULL` (for example `<UITextInputTraits>` selectors such as `isSecureTextEntry` and `autocorrectionType` that `UITextField` and `UITextView` forward at runtime via `-forwardingTargetForSelector:`), `methodOfClass()` walks the protocols adopted by the class, its superclasses and parent protocols (`class_copyProtocolList()`, `protocol_copyProtocolList()`, `protocol_getMethodDescription()`, `protocol_copyPropertyList2()`), and guards each call at runtime with `-[object respondsToSelector:]` (`Member.isAvailable`) so unimplemented `@optional` protocol selectors are omitted without raising `NSInvalidArgumentException`. A pattern only selects properties, including adopted protocol properties, as the name of any other method, e.g. `invalidate`, doesn't say whether it only returns a value.

See [Decoders for Objective-C Hooks](../decoders/objc.md).

**Sources:**

- [`objcObjects.ts`](../../frooky/agent/src/ios/objc/decoders/helpers/objcObjects.ts) (the types of an object, and how it is read), [`objcFields.ts`](../../frooky/agent/src/ios/objc/decoders/helpers/objcFields.ts), [`swiftDecoderResolver.ts`](../../frooky/agent/src/ios/swift/decoders/framework/swiftDecoderResolver.ts) (`swiftFieldsOf()`), [`objcMethods.ts`](../../frooky/agent/src/ios/objc/decoders/helpers/objcMethods.ts)
- [`objcRegistry.ts`](../../frooky/agent/src/ios/objc/decoders/framework/objcRegistry.ts) (one entry per class above, which also applies to its subclasses), [`objcValues.ts`](../../frooky/agent/src/ios/objc/decoders/helpers/objcValues.ts) (their functions), [`objcDecodingRules.ts`](../../frooky/agent/src/ios/objc/decoders/framework/objcDecodingRules.ts) (the last two rows)
- [`objcClassInfo.ts`](../../frooky/agent/src/ios/objc/decoders/helpers/objcClassInfo.ts) (`classInfo()`)

## Capture

A recorded call of an Objective-C hook goes through the [common steps](./events.md#capture-an-event). With the Interceptor (`enter` and `leave` in `createCallbacks()`):

1. **On enter:** the `callerFilter` first, then the re-entry guard. The arguments are read from the call's registers and stack (`collectArgs()`), as for [native hooks](./native.md#capture): `float` and `double` arguments in FP registers from the CPU context, all others from Frida's `args`, after `self` and `_cmd`. Then the `in` arguments are decoded and checked against their `argFilter`. The stack trace comes last, so an `argFilter` saves the stack walk.
2. **The original runs** and returns to the Interceptor.
3. **On leave:** a `float` or `double` return value is read from the FP register, any other from Frida's return value. The return value is decoded first and checked against the `returnFilter`, then the `out` arguments, e.g. an `NSError **`, whose pointer was kept from enter.
4. **Event:** `ObjcHookEvent` with `objcClass`, and `method` (`-` or `+` and the selector), and for an instance method `self`'s address as `objectId`, which tells calls on the same object apart.

Every call is recorded on leave, also of a method that returns `void`, as only then it's known whether it threw.

A swizzled method goes through the same decoding in `enterSwizzled()` and `leaveSwizzled()`, with the arguments the `NativeCallback` received.

**Sources:**

- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts) (`createCallbacks()`, `leave()`)
- [`objcStructs.ts`](../../frooky/agent/src/ios/objc/objcStructs.ts) (`planArgPlaces()`), [`nativeFloatArgs.ts`](../../frooky/agent/src/shared/gum/nativeFloatArgs.ts) (`collectArgs()`, `readFloatArgBits()`)
- [`objcHookEvent.ts`](../../frooky/agent/src/ios/objc/hook/objcHookEvent.ts)

### Exceptions

Frida runs no `onLeave` for a call that an exception leaves. A swizzle doesn't get control back either: the exception unwinds its JavaScript frames with the others. So `UnwoundCalls` keeps the running calls of all hooked methods with their stack pointer, and finds out itself which of them have ended. Native hooks use it too:

1. **On `@throw`, before the stack is unwound,** it reads the exception and the `out` parameters, and marks the running calls of this thread. What tells it of the exception:
   - **A hook of `__cxa_throw()`**, which C++ and `@throw` call.
   - **[`objc_setExceptionPreprocessor()`](https://github.com/apple-oss-distributions/objc4/blob/main/runtime/objc-exception.h)** on an iPhone without a jailbreak, where that function can't be hooked. frooky's preprocessor runs the one of Foundation after its own. C++ has nothing like it.
2. **A marked call has ended once its thread is above it on the stack,** as the stack grows down. frooky compares the stack pointers when the thread calls the next hooked method, and every 10 ms for up to a second from the JavaScript thread. When frooky stops, it records the calls that are still marked. On an iPhone without a jailbreak, where it sees no `@catch`, it only records those that have ended, as the others can still be running.
3. **A call that returns loses its mark.** Its method caught the exception, so it is recorded as usual.

A method with the `@catch` needs one more step with the Interceptor. To unwind a stack, Frida gives the frames their return addresses back, so such a method returns past the Interceptor, without `onLeave`:

- A hook of `__cxa_begin_catch()` shows that the exception stops below this call.
- A hook of `__cxa_rethrow()` shows that it goes on, e.g. after a `@finally`.

The call is then recorded once it has ended, without `exception` and without a return value.

**Source:** [`unwoundCalls.ts`](../../frooky/agent/src/shared/hook/unwoundCalls.ts), [`iosExceptions.ts`](../../frooky/agent/src/ios/iosExceptions.ts)

## Stack Traces

An Objective-C hook captures native frames only, with `nativeStackTrace: true`; `javaStackTrace` is only for Android. `IosStackTrace` symbolizes the frames, so Objective-C methods show up by their names, e.g. `-[NSURLSession dataTaskWithRequest:] (CFNetwork:0x1a2b3c)`.

- **Interceptor:** the stack is walked from the call's CPU context (`nativeStackFrames()`), after `detectUnsafeContext()`.
- **Swizzled:** the stack is walked from the context of the `NativeCallback` (`swizzledStackFrames()`), for which Frida leaves out the frames of the callback itself. One walk serves all hooks of the call that need a stack trace, up to the largest `maxStackFrames` of the method's hooks. Before it, `detectUnsafeContext()` checks the call once, with the callback's context (Frida's `CallbackContext`), whose `sp` is on the calling thread's stack.

**Swizzled callers leave no frames:** if a caller of the method is swizzled too, the frames of Frida and its JavaScript engine are between the caller's own code and what called it. frooky leaves out these frames, whose addresses are in no loaded module, as Frida hides its own. It then goes on from the context of the caller's callback, which it keeps while the method runs (`runningCallbacks()`). It follows the frame records from one context to the next, so it never takes the callback of another thread. Native and Swift hooks do the same.

On `signal-stack` or `low-stack`, nothing is walked in both cases, and the stack trace is skipped with that reason. `linker-busy` and `before-ready` don't occur on iOS, see [Native Hooks: Unsafe Calls](./native.md#unsafe-calls).

**Sources:**

- [`iosStackTrace.ts`](../../frooky/agent/src/ios/iosStackTrace.ts)
- [`nativeStackTrace.ts`](../../frooky/agent/src/shared/gum/nativeStackTrace.ts) (`swizzledStackFrames()`)
- [`objcSwizzle.ts`](../../frooky/agent/src/ios/objc/hook/objcSwizzle.ts), [`unsafeContext.ts`](../../frooky/agent/src/shared/gum/unsafeContext.ts) (`detectUnsafeContext()`)

## Caching

Besides the [shared caches](./README.md#caching):

| What                                                         | Cached per                                                     | Where                                                        |
| ------------------------------------------------------------ | -------------------------------------------------------------- | ------------------------------------------------------------ |
| Class lookup                                                 | class name and `includeSubclasses`, for all hooks that name it | `ObjcHookManager.resolveHooks()`                             |
| Names of the loaded classes, for patterns                    | resolution pass, and number of loaded classes                  | `ObjcHookManager.resolveHooks()`, `objcBridgeWorkarounds.ts` |
| Index of direct subclasses                                   | number of loaded classes: rebuilt when it changes              | `objcSubclasses.ts`                                          |
| Subclasses of a class                                        | class, until the index is rebuilt                              | `objcSubclasses.ts`                                          |
| Argument places and decoders                                 | hook, when it is installed                                     | `ObjcHookManager.createCallbacks()`                          |
| Family and public name of an object's class                  | runtime class                                                  | `classInfo()`                                                |
| Signature, original implementation and callback of a swizzle | method                                                         | `ObjcSwizzler`                                               |

**Source:** the files in the `Where` column
