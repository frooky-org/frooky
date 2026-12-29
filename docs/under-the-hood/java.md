# Under the Hood: Java Hooks

How frooky hooks methods of Java and Kotlin classes (`javaClass:` collections) on Android. What all hook kinds share is in [Under the Hood](./README.md), [Decoders](./decoders.md), [Events](./events.md) and [Scripts and Runtimes](./runtime.md). How to write Java hooks is in [Java Hook Declaration](../java-hook-declaration.md).

> [!NOTE]
> **Optional reading.** You don't need this page to use frooky, to write hook files or to read the output: the pages of the [documentation index](../README.md) have all you need for that.

<!-- TOC -->

- [Overview](#overview)
- [Life of a Hook](#life-of-a-hook)
  - [Resolve the Class](#resolve-the-class)
  - [Resolve the Method](#resolve-the-method)
  - [Install the Hook](#install-the-hook)
  - [Workarounds for frida-java-bridge and ART](#workarounds-for-frida-java-bridge-and-art)
  - [Timing](#timing)
  - [Unhooking](#unhooking)
- [Filters](#filters)
  - [Caller Filters](#caller-filters)
    - [Checking Callers in C](#checking-callers-in-c)
  - [Inherited Methods](#inherited-methods)
  - [Danger Zone: Blocked Java Methods](#danger-zone-blocked-java-methods)
- [Decoders](#decoders)
  - [Decoding Without Side Effects](#decoding-without-side-effects)
- [Capture](#capture)
- [Stack Traces](#stack-traces)
- [Caching](#caching)

<!-- /TOC -->

## Overview

`JavaHookManager` resolves and installs Java hooks, with [frida-java-bridge](https://github.com/frida/frida-java-bridge). A Java hook declaration names a class (or a class pattern) and a method name; it installs one hook per overload it resolves to.

frooky hooks a Java method by replacing its implementation (`method.implementation = ...`): frida-java-bridge makes a native copy of the method's `ArtMethod` (the replacement) and routes ART's calls to a JavaScript function.

The bridge allows one replacement per method, so frooky installs one **dispatcher** per overload (`HookedOverload`). It runs all the hooks on that overload, from every hook file, and calls the original method once.

A Java value is an object, so frooky decodes it by its runtime class where the declared type says little, e.g. a parameter declared as `java.lang.Object` or `java.util.Map` (see [Decoders](#decoders)).

**Sources:**

- [`javaHookManager.ts`](../../frooky/agent/src/android/java/hook/javaHookManager.ts)
- [`javaBlockedMethods.ts`](../../frooky/agent/src/android/java/hook/javaBlockedMethods.ts)
- [`javaClassResolver.ts`](../../frooky/agent/src/android/java/hook/javaClassResolver.ts), [`javaMethodResolver.ts`](../../frooky/agent/src/android/java/hook/javaMethodResolver.ts)

## Life of a Hook

```mermaid
flowchart LR
    decl(( )) -->|class| loaded{"in the default<br/>class loader?"}
    loaded -->|yes| found(["found"])
    loaded -->|no| tr["at targetReady: in every<br/>class loader the app has"]
    tr -->|yes| found
    tr -->|no| watch(["waiting: looked up in<br/>each new class loader"])
    watch -->|"a class loader<br/>that has it is created"| found
    pat(( )) -->|wildcard pattern| match["at targetReady: match the class<br/>names of every class loader,<br/>then of each new one"]
    match -->|a match| found
    match -->|no match| watch
    found --> m["the method by name,<br/>then its overloads"]
    m -->|exists| hooks(["one hook per overload"])
    m -->|missing| nf(["not found"])
```

### Resolve the Class

`JavaHookManager.resolveHooks()` groups the declarations by their class and `classLoader` and looks each group up once, without polling, see [Resolutions](./README.md#resolutions-right-away-or-later). A class that isn't loaded yet is found when the app creates a class loader that has it.

A **Java class**, e.g. `javax.crypto.Cipher` or `org.owasp.mastestapp.MainActivity`, is looked up by `JavaClassResolver`, first by `findImmediate()` (step 1), then by `watch()` (steps 2 and 3):

1. In the default class loader with `Java.use()`. It has the Android framework's classes, also before the app runs, so a framework class is found right away.
2. Otherwise at `targetReady`, in every class loader the app has by then (`Java.enumerateClassLoadersSync()`), e.g. the `PathClassLoader` with the app's own classes.
3. Otherwise the declaration is `waiting`, and frooky looks the class up in each new class loader while it is created, before any of its classes are used.
   - From `targetReady` on, it watches the constructors of `BaseDexClassLoader` and its subclasses, which every class loader that reads dex files runs.
   - The watch is an observer on the constructor's `HookedOverload`, which runs after the original constructor, next to any hooks on it.

In each of these places, a nested class written with `.` is tried with `$` as well, see [Nested Classes](../java-hook-declaration.md#nested-classes). [`inputJavaNames.ts`](../../frooky/agent/src/shared/input/inputJavaNames.ts) holds the rules for these names.

With `classLoader`, the class is only looked up in instances of that class loader class, also from `targetReady` on: in those that exist by then, and in every class that one of them loads later. For the latter, frooky hooks its `loadClass(String)`, or the one it inherits, and checks each class it returns, before the app gets it.

A **wildcard pattern**, e.g. `org.owasp.*.HttpClient`, can match several classes. It is matched in two phases by `matchPatterns()`:

1. **At `targetReady`,** against the loaded classes and the class names in the dex files of every class loader. This runs on a timer rather than the app's main thread, as it reads every class name of the app.
2. **After that,** for the rest of the session, against the dex files of each new class loader while it is created. With `classLoader`, there is no first phase: each class that an instance of that class loader loads is matched.

- **One pass for all patterns:** the patterns of all declarations that wait for `targetReady` are matched together, which lists the class loaders and class names once.
- **Fixed parts first:** frooky first looks for the fixed parts of a pattern in a name, which rules out most of the tens of thousands of names at little cost.
- **Later matches:** their hooks are added to the same declaration, and a class that several class loaders return is hooked once.
- **No match:** a pattern without a match by `targetReady` is `waiting` until its first match.

frooky doesn't use the bridge's `Java.enumerateMethods()` for this:

- It only lists the classes that are loaded already, so the first calls of a class that the app uses later would be missed.
- It can't search the dex files of one new class loader.
- Its patterns differ from those of a hook file: its `*` matches across dots.

As soon as the class is found, frooky resolves the [method](#resolve-the-method) in it, in the same callback: for a class loader that is created later, on the app's thread, before the app uses its classes.

With **`includeSubclasses: true`**, `JavaClassResolver` discovers concrete subclasses and interface implementations without loading unrelated classes or running their `<clinit>` static initializers:

1. **Already-loaded classes:** `loadedSubtypesOf()` visits `mirror::Class` entries in ART's `ClassLinker::VisitClasses`, walking `superClass` and `ifTable` pointers in native code (`compileCModule()`) inside `withRunnableArtThread()`.
2. **Unloaded DEX classes:** `dexSubtypesInLoaders()` scans the in-memory DEX `class_def_item` tables (`superclass_idx` and `interfaces_off` transitive closure across standard DEX, DEX v041 containers and CompactDex) and checks `class_data_item` method names, calling `Java.use()` only on subtypes that declare a matching concrete method.
3. **Classes loaded later:** new `BaseDexClassLoader` instances are scanned in `onNewLoader()`, and custom `classLoader` targets check `isAssignableFrom()` in `onLoadClass()`.

**Sources:**

- [`javaHookManager.ts`](../../frooky/agent/src/android/java/hook/javaHookManager.ts) (`resolveHooks()`)
- [`javaClassResolver.ts`](../../frooky/agent/src/android/java/hook/javaClassResolver.ts) (`findImmediate()`, `watch()`, `matchPatterns()`)
- [`javaSubclasses.ts`](../../frooky/agent/src/android/java/javaSubclasses.ts) (`loadedSubtypesOf()`, `dexSubtypesInLoaders()`, `subclassesOverridingBatch()`)

### Resolve the Method

A **Java method** is resolved by `resolveMethodHooks()`:

1. It looks up the method by name on the class (`javaClass[method]`). frida-java-bridge returns a method dispatcher with all overloads of that name. A method name with a wildcard is matched against the methods the class declares itself, not inherited methods or constructors.
2. Without `params`, every overload is hooked, each as its own hook. Its parameters are built from the overload's argument types, e.g. `[B`, `int` or `java.lang.String`, each with the decoder settings of the declaration. The return type comes from the overload as well. So a Java hook needs no `params` or `returns` in the hook file.
3. With `params`, only the overload with these types is hooked (`findOverloads()`), with the parameters of the hook file, and not a compiler `bridge` method with the same types. If it doesn't exist, the hook is skipped with a warning. The types can be written in several ways:
   - Array types (`byte[]`) were normalized to those of Frida (`[B`).
   - Nested classes written with `.` and classes without their package (`String`) are compared with the argument types of the overloads.

frida-java-bridge also finds a method that the class inherits, as a method of the class that declares it. frooky hooks it there, with a check for the class, see [Inherited Methods](#inherited-methods).

Interfaces and `abstract` methods have no implementation of their own (ART copies `default` interface methods into implementing classes). Without `includeSubclasses: true`, frooky skips them and warns; on concrete classes, `warnAboutOverridingSubclasses()` warns when already-loaded subclasses override a hooked method. It compares every loaded class with the hooked ones, so it runs right after the hooks are installed (`checkLater()`). With `includeSubclasses: true`, `resolveMethodHooks()` hooks concrete implementations declared on each subtype and skips synthetic compiler `bridge` methods (`ACC_BRIDGE`) when concrete non-bridge overloads exist, so generic interface and superclass calls record once with concrete parameter types. `java.lang.Object` with `includeSubclasses: true` is blocked in `javaBlockedMethods.ts`.

A method that doesn't exist, or a declaration whose `params` fit no overload, is logged as a warning, and the declaration is `not found`.

**Source:**

- [`javaMethodResolver.ts`](../../frooky/agent/src/android/java/hook/javaMethodResolver.ts) (`resolveMethodHooks()`, `resolveOverloads()`, `inheritingClass()`)

### Install the Hook

`installHooks()` prepares each hook (`prepareHook()`): it resolves the decoders of its parameters and return value once (see [Decoders](#decoders)) and, for an inherited method, keeps a global reference to the class whose instances it records. Then it adds the hook to the overload's `HookedOverload`. For the first hook of an overload, `hookedOverload()` creates and installs it:

1. It prepares the class's `ClassFactory` once per class loader (`prepareFactory()`). frida-java-bridge looks up `Class.isAssignableFrom()` and `Class.isInstance()` when it first converts a value of an object type, and that lookup builds strings with `StringBuilder`. With `StringBuilder` hooked, the lookup would run the hook again before it finishes.
2. It applies the [workarounds](#workarounds-for-frida-java-bridge-and-art) that have to run before the first hook of all (`awaitGcInstrumentation()`) and before a class's first hook (`initializeClass()`).
3. It warns if the method is already replaced, e.g. by a `-l` script: frooky's dispatcher replaces the existing one, which no longer runs.
4. It replaces the method with the dispatcher (`installJavaHook()`) and repairs the replacement's access flags (`repairAccessFlags()`).

A `HookedOverload` has three lists, each replaced, never changed, so a call in progress keeps the ones it started with:

- **hooks:** the installed hooks of the overload, from every hook file.
- **observers:** run after the original method, e.g. `JavaClassResolver`'s look at each new class loader.
- **barriers:** run before the hooks and the original method, e.g. the wait that holds the app's main thread back at `targetReady` (`holdBack()`, see [Android](./README.md#android-targetready)).

**Sources:**

- [`javaHookManager.ts`](../../frooky/agent/src/android/java/hook/javaHookManager.ts) (`installHooks()`, `hookedOverload()`, `prepareFactory()`, `holdBack()`, `observe()`)

### Workarounds for frida-java-bridge and ART

`javaBridgeWorkarounds.ts` has what only frida-java-bridge can really solve, one section each, with a proposal for a pull request.

**Bugs.** Most of them also break the app with a plain Frida hook that only calls the original method:

- **Android 16 and later:** A hook on an intrinsic or a precompiled boot image method overflows the stack, e.g. `String.equals()`
  - Fix: `repairAccessFlags()`: the replacement loses the flags that cause this (those of an intrinsic above the low 16 bits, or `kAccPreCompiled`) and gets `kAccCompileDontBother`; the original's flags are restored on unhook
- **Android 12 and 13:** Hooks on a class that isn't initialized yet miss calls
  - Fix: `initializeClass()`: `Class.forName(name, true, loader)` before the class's first hook, which runs its static initializer on frooky's thread, earlier than the app would
- **ARM64, seen on Android 15:** A hook on a static method misses calls if its class was initialized just before, as ART finishes that later and then sets the entry point of the method again
  - Fix: `publishInitializedClasses()`: before such a hook, ART's own function finishes it for all initialized classes, which runs no code of the app
- **Android 12 (any version possible):** A hook installed while a copying GC runs crashes the app on its first call
  - Fix: `awaitGcInstrumentation()`: before the first hook, hook and unhook a method nothing calls, which attaches the bridge's GC listeners, then wait until no GC runs
- **frida-java-bridge 7.1.0+:** Two methods with the same AOT code (e.g. a shared JNI trampoline), reverted out of order, corrupt it
  - Fix: `installJavaHook()` and `revertJavaHook()` count the users of each code address and patch it once
- **Android 15+ (`userfaultfd` GC):** Patching an `ArtMethod` or its `LinearAlloc` clone during MarkCompact compaction throws access violation
  - Fix: `installJavaHook()`, `repairAccessFlags()` and `revertJavaHook()` fault `ArtMethod` ranges in natively (`exceptions: "propagate"`) so ART's `SIGBUS` handler maps them
- **Android 15:** `Java.enumerateLoadedClassesSync()` deadlocks with class definition and the MarkCompact GC
  - Fix: `enumerateLoadedClassNames()` reads each class's descriptor natively inside ART's class visitor, used by `matchPatterns()`
- **All versions:** A hooked method with a generic parameter that returns a primitive array, e.g. `int[] convertToIntArray(List<Integer>)`, crashes the app
  - Fix: `Env.prototype.getArrayTypeName()` is wrapped to return the names of arrays (`[I` instead of `[Lint;`)
- **All versions:** A hook on `StringBuilder.append()` or `toString()` calls itself until the stack overflows, as the bridge uses a `StringBuilder` when a method is first used
  - Fix: `resolveClassMembers()` uses the methods that a hook needs before the first hook of a class loader
- **All versions:** A thread that is still in a hook crashes after the hook is removed
  - Fix: `RetiredReplacements` keeps what the bridge drops until no call is in it, see [Unhooking](#unhooking)
- **All versions:** A method of `.class` that returns an array, e.g. `getInterfaces()`, throws `ClassNotFoundException` for a class of some class loaders, e.g. of a `PathClassLoader` without a parent
  - Fix: `classObjectOf()` uses the `java.lang.Class` of the default class factory
- **ARM64, seen on Android 16 while an app starts:** The first `Java.use()` throws an access violation, and a later one crashes the app. To suspend a thread, ART lets compiled Java code read address 0 and handles the signal itself, but Frida takes the signal while the bridge loads ART's JVMTI plugin
  - Fix: `loadJvmti()` loads it before any `Java.use()`, also one of a user script, with `exceptions: "propagate"`, so the signal reaches ART
- **All versions:** If installing a hook fails halfway, `method.implementation` keeps the replacement that is only half installed, and reverting it can throw a `TypeError`
  - Fix: `cleanupFailedImplementation()` reverts what was installed, so the method is as before
- **All versions:** A hook cuts each `String` that a method takes or returns at its first NUL character, and a method that gets half a surrogate pair, e.g. a text that was cut inside an emoji, doesn't run
  - Fix: `Env.prototype.stringFromJni()` and `newStringUtf()` are replaced: such a text is read and created by its UTF-16 code units
- **All versions:** A hooked constructor of an inner class with a generic parameter, e.g. of `TreeMap.EntryIterator`, doesn't run, and the app goes on with an object whose fields aren't set
  - Fix: `Env.prototype.javaLangReflectConstructor()` makes the bridge read the parameters with `getParameterTypes()`, which also has the outer object
- **All versions:** The app aborts if a constructor of a hooked class or an overload of a hooked method has a parameter of a class that the app doesn't have
  - Fix: `Env.prototype.getArrayLength()` throws the pending `NoClassDefFoundError`, so frooky only skips this overload, or the hook of the constructors
- **All versions:** The app aborts if a hooked method throws an exception whose `toString()` returns null or throws
  - Fix: `Env.prototype.throwIfExceptionPending()` is replaced, and then uses the name of the class

**No bugs.** The bridge works as designed, but frooky needs more:

- **Overloads of superclasses:** the bridge looks a method up by its name and stops at the first class that declares one. `dispatchersOfSuperclasses()` also finds an overload that only a superclass declares, e.g. `BufferedInputStream.read(byte[])`.
- **IDs of fields and methods:** `declaredMembersOf()` and `fieldIdOf()` read them from the bridge's own model of a class, which has no public interface.
- **No global references per method while hooks are installed:** the bridge frees the reference of a wrapper only once the JS thread is idle, also after `$dispose()`. While a pattern installs thousands of hooks it never is, and ART ends an app with more than 51,200 global references. So `declaredMethodNames()` reads the methods of a class through JNI, with local references, and `prepareFactory()` looks up the class loader once per class.
- **Wrappers without a global reference:** `borrowAs()` and `wrapPrimitiveArray()` create a wrapper that is only valid during the call. `Java.cast()` creates a global reference, whose deletion makes the threads of the app wait: 19.1 µs instead of 48.3 µs on an ARM64 emulator (2.5×).
- **The first hook of an app:** to find two functions of ART's interpreter (four before Android 14), the bridge lists about 15,000 symbols of `libart.so` and compares their names. `withInterpreterFunctions()` looks the functions up by name, and lets the bridge list only these: 63 ms instead of 105 ms for one hook on an ARM64 emulator (1.7×).
- **An array of objects after the call:** a hook gets it as a copy of the elements from before the call. `arrayReference()` reads the array itself, for a parameter with `direction: out` or `inout`.
- **Reading object memory in runnable state:** `inRunnableThread()` enters ART's `kRunnable` state through the bridge's `withRunnableArtThread()` before reading the heap, so the MarkCompact GC cannot remap `dalvik-main space` underneath a check.

**Source:**

- [`javaBridgeWorkarounds.ts`](../../frooky/agent/src/android/java/javaBridgeWorkarounds.ts)

### Timing

Java hooks don't wait for `targetReady`, only lookups do that need the app's class loaders. These are the lookups of a class that the default class loader doesn't have, and all lookups with a class wildcard, a `classLoader` or `includeSubclasses: true`:

| Class                                                                               | Hooked                                                                       |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| A framework class named exactly, e.g. `javax.crypto.Cipher`                         | Right away, in stage 1 (paused at spawn), before `loadFrookyConfigs` returns |
| An app class, e.g. `org.owasp.mastestapp.MainActivity`                              | At `targetReady`, before the app's main thread loads the `Application` class |
| Classes that match a wildcard, or with a `classLoader` or `includeSubclasses: true` | From `targetReady` on, also framework classes                                |
| A class of a class loader the app creates later, e.g. a plugin                      | While that class loader is created, before the app uses its classes          |

Between the resume and `targetReady` (stage 2), app classes stay `resolving`. See [Native Hooks: Timing on Android](./native.md#timing-on-android) for the stages and what native hooks do in each.

The hooks that wait for `targetReady` are installed while frooky holds the app's main thread back, see [Android](./README.md#android-targetready).

### Unhooking

A Java method is reverted by setting its `implementation` back to `null` (`revertJavaHook()`) once no hook, observer or barrier is left on the overload. This is done in reverse installation order (LIFO), so methods sharing an ART trampoline unwind cleanly. An overload that fails to unhook stays registered, and hooks added later run in its replacement.

**A thread can still be in the replacement after that.** Reverting drops frida-java-bridge's only reference to it (its cloned `ArtMethod` and `NativeCallback`), so the next garbage collection would crash a thread:

- that ART already routed to the replacement
- that is inside the original method, which can block for any time
- that waits for the JS lock
- that returns through ART's JNI trampoline

Hot methods such as `StringBuilder.append()` are called by many threads at once, so unhooking them hits this.

**`RetiredReplacements` keeps each reverted replacement** until no call is in it and none has finished for 1s: the dispatcher counts the calls in flight and the ones that finished (`countCalls()`).

- A replacement on a captured [stack](#stack-traces) that isn't read yet is kept too, as ART looks the method up when it writes the stack's text.
- The global reference to an inherited method's class is released the same way.

**Before frooky detaches,** `prepareDetach()` reverts every overload, also those `JavaClassResolver` observes, and waits up to 3s until every replacement is released. It warns if threads are still inside one, as the app may then crash when frooky detaches. Hooks resolved afterwards aren't installed.

**Sources:**

- [`javaHookManager.ts`](../../frooky/agent/src/android/java/hook/javaHookManager.ts) (`unregisterHooks()`, `revertUnused()`, `prepareDetach()`)
- [`javaBridgeWorkarounds.ts`](../../frooky/agent/src/android/java/javaBridgeWorkarounds.ts) (`RetiredReplacements`, `countCalls()`)

## Filters

### Caller Filters

The filter is matched against each frame of the Java stack as `<class>.<method>`:

1. C code checks the call before it enters JavaScript, see [Checking Callers in C](#checking-callers-in-c). It drops a call that no hook of the method records, and passes on every other one.
2. The dispatcher passes the call to `PlatformStackTrace.build()` with `filterCallers`, which reads the Java stack (see [Stack Traces](#stack-traces)).
3. It matches each frame except the hooked method itself on top.
4. If no frame matches, or with `not` if one does, the call is dropped: it still runs the original method, without decoding the arguments that have no `argFilter`, and without an event.

Normalization turns the text of a Java hook's `equals`, `startsWith` and `contains` into a regular expression (`toJavaCallerFilter()`), in which `.` also finds the `$` of a nested class and `$init` finds `<init>`.

So a Java `callerFilter` matches any caller up the stack, not only the direct one, and costs a walk of the Java stack per call. A hook with a `callerFilter` is treated like one that records a stack trace (`needsStackTrace`).

**Names of methods are remembered,** as they are only in the text of the stack, and writing it takes most of the time:

1. ART keeps the stack of a `Throwable` in its private field `backtrace` as the addresses of the methods (`ArtMethod`), which `stackMethods()` reads at once.
2. `hasMatchingCaller()` looks up for each address whether the filter matches it.
3. Only a stack with a method that frooky doesn't know yet is read as text, which has one frame per address, in the same order.

An address can belong to another method later. So frooky keeps the classes of the known methods loaded, and forgets all methods before it frees the copy of a method that frida-java-bridge made for a hook. If ART keeps the stack in another way, every stack is read as text.

#### Checking Callers in C

frida-java-bridge replaces a hooked method with a native one, whose entry (`jniCode` of the `ArtMethod`) is a `NativeCallback`. Before JavaScript gets the call, the bridge wraps the object and its arguments, and JavaScript then has to call the original method. For a call that is dropped, this takes several times as long as the check itself.

So `JavaNativeCallerFilter` points `jniCode` to an entry of frooky's own if all hooks of the method have a `callerFilter`:

1. **The entry** is a few instructions of machine code per method. It saves the registers with the arguments and calls `enter()`, C code that is compiled once for all methods.
2. **`enter()` creates a `Throwable`** and reads the addresses of the methods from its `backtrace`, as `stackMethods()` does.
3. **It looks up each address in a table** (`MethodTable`), which has a bit for each filter that matches the method. JavaScript fills the table whenever it learns a name. Methods with the same filters share one.
4. **If no hook records the call,** it calls the original method with JNI (`CallNonvirtual<Type>MethodA()`), as the bridge does. The JavaScript lock isn't needed, so other threads don't wait.
5. **Otherwise the entry restores the registers** and jumps to the `NativeCallback`, as if it hadn't been there. This is also the case for a method that isn't in the table yet, so JavaScript only sees the first dropped call from each place.

- **Not used** for a method with another hook without a `callerFilter`, for [inherited methods](#inherited-methods), and where ART keeps the stack in another way. JavaScript then checks every call.
- **With an `argFilter` too,** the callers are checked first, as this takes less time than getting into JavaScript.
- **A hook on the constructor of `Throwable`** doesn't call itself: a thread that creates a `Throwable` for the check goes right on to the original method.
- **Removing a hook** writes the old `jniCode` back. The entry is never used for another method, as a thread can be about to jump into it.

The walk needs the Java VM and a safe context. So the filter can't be checked on a thread that isn't attached to the VM, or in some [unsafe contexts](#stack-traces), and these calls are dropped.

**Sources:**

- [`androidStackTrace.ts`](../../frooky/agent/src/android/androidStackTrace.ts) (Java `callerFilter`)
- [`javaNativeCallerFilter.ts`](../../frooky/agent/src/android/java/hook/javaNativeCallerFilter.ts)
- [`javaCallerFilter.ts`](../../frooky/agent/src/android/java/javaCallerFilter.ts) (`hasMatchingCaller()`, `forgetMethods()`)
- [`jni.ts`](../../frooky/agent/src/android/java/jni.ts) (`stackMethods()`)
- [`callerFilter.ts`](../../frooky/agent/src/shared/hook/callerFilter.ts) (`compileCallerFilter()`)
- [`inputJavaNames.ts`](../../frooky/agent/src/shared/input/inputJavaNames.ts) (`toJavaCallerFilter()`)

### Inherited Methods

frida-java-bridge finds a method that a class inherits as a method of the class that declares it, e.g. `put` of `java.util.HashMap` for a subclass `com.example.Headers`. A hook on it runs for the calls on every object of the declaring class.

So the hook gets the class it was declared for (`inheritedBy`), and the dispatcher drops each call whose `this` isn't an instance of that class (`receiverClass.isInstance()`), before the stack trace and the decoders. Dropped calls count as filtered.

- If a class pattern also matches the declaring class, the inheriting class isn't hooked again: the declaring class's hook records these calls already.
- An inherited static method is skipped with a warning: a static call has no instance to tell the calls through the subclass apart by. Hook it on the declaring class.

See [`07_inherited_methods.yaml`](../examples/android/java/01_basic_hooking/07_inherited_methods.yaml).

### Danger Zone: Blocked Java Methods

A few Java methods break the app however they are hooked, also with a plain Frida script that only calls the original method. frooky drops hooks on them while it [normalizes the hook declarations](./README.md#host-validation-and-normalization), and logs a warning instead.

Most of them look up their caller on the stack. frida-java-bridge calls the original method from its replacement of it, whose class is the hooked method's own class. These methods then see a boot class as their caller instead of the app's class:

| Method                                                | Why                                                                                                                                                                                                                                 |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `java.lang.String.$init`                              | ART runs each `String` constructor as a `java.lang.StringFactory` method, so the hook never runs. On Android 12, ART finds no `StringFactory` method for the hooked constructor and aborts the app.                                 |
| `java.lang.Object.$init`                              | Every object allocation in the runtime calls `Object.<init>`, so hooking it floods the event log and destabilizes ART.                                                                                                              |
| `java.lang.Object.getClass`                           | frida-java-bridge checks the type of an object with `Class.isInstance()`, which calls `getClass()` itself on Android 12 and 14, so the hook calls itself until the thread's stack overflows. On Android 13 it didn't crash the app. |
| `java.lang.Class.forName(String)`                     | It loads the class with its caller's class loader, which becomes the boot class loader: the app's classes aren't found (`ClassNotFoundException`).                                                                                  |
| `System.loadLibrary`, `Runtime.loadLibrary(String)`   | It loads the library with its caller's class loader, which becomes the boot class loader: the app's libraries aren't found (`UnsatisfiedLinkError`).                                                                                |
| `System.load`, `Runtime.load(String)`                 | It loads the library for its caller's class loader, which becomes the boot class loader: the app's native methods aren't found in it (`UnsatisfiedLinkError`).                                                                      |
| `newUpdater` of the `Atomic*FieldUpdater` classes     | It checks its caller's access to the field, and the caller becomes the updater class: it throws `IllegalAccessException` on private fields, e.g. those of Kotlin coroutines.                                                        |
| `VMStack.getStackClass2`, `Reflection.getCallerClass` | The hook adds a frame, so they return the wrong caller and e.g. `Class.forName()` doesn't find the app's classes. On Android 15, `getCallerClass` didn't break the app.                                                             |

- **How a method is matched:** by the exact class name and, for `forName` and the methods of `Runtime`, by the parameter types.
- **When a hook is dropped:** a hook with `params` on a blocked overload while the hook declarations are normalized. A hook on every overload skips the blocked ones when the class is resolved (`resolveOverloads()`).
- **Measured** on Android 12 and 15 (x86_64), `load` and the methods of `Runtime` only on Android 15.

See [Blocked Functions](../app-stability.md#blocked-functions) for the list with alternatives.

**Sources:**

- [`javaBlockedMethods.ts`](../../frooky/agent/src/android/java/hook/javaBlockedMethods.ts) (`BLOCKED_METHODS`, `findBlockedMethod()`)
- [`javaMethodResolver.ts`](../../frooky/agent/src/android/java/hook/javaMethodResolver.ts) (blocked overloads of a hook on every overload)

## Decoders

Java hooks share [the way to a decoder](./decoders.md) with all other hooks. This section is about what `JavaDecoderResolver` adds:

```mermaid
flowchart LR
    value(["parameter or<br/>return value"]) --> type{"declared<br/>type"}
    type -->|"e.g. int, String,<br/>byte[], String[]"| fixed["one decoder,<br/>chosen with the hook"]
    type -->|"any other class<br/>or interface"| runtime["one decoder per class,<br/>chosen with its first object"]
```

- **Types of an object** (`typeNames()`): its class and its superclasses, then their interfaces, each before those that it extends, and `java.lang.Object`. The first one with an entry in `types` or in the [registry](./decoders.md#registries) (`JAVA_REGISTRY`) decides, e.g. `Intent` for a `LabeledIntent`.
- **The rules for a type without an entry** (`ruleFor()` in `javaDecodingRules.ts`): a primitive by its value, an array by its elements, an object with a `toString()` of its own by this text, and any other by its fields. An enum, a `Map` and an `Iterable` have an entry in the registry, which applies to all their classes.
- **Direct calls of JNI** ([`jni.ts`](../../frooky/agent/src/android/java/jni.ts)) read what most values need: the text of a `java.lang.String`, the elements of an array, a `List` or a `Map`, and the identity hash code. The Java bridge takes 3 to 10 times as long.
- **Name of the class:** `RuntimeClassName` (`jni.ts`) only looks it up if the object isn't of the class of the last one.
- **Fields and methods** (`javaMembers.ts`) are read by the IDs that the bridge has of a class (`declaredMembersOf()`). Android hides private fields of its classes from the reflection of an app, but not from these.
- **References:** JNI references to the values of an object are freed after they are read (`inLocalFrame()`), as a thread can only have a limited number of them. Those of a list or a map are freed after every 32 elements.

### Decoding Without Side Effects

A decoder must not change what the app does. What it reads on its own changes no object, and of the app's code it only runs a `toString()`, see [What Is a Decoder?](../decoders/README.md#what-is-a-decoder). Three parts of the code ensure that:

- **`runsAppCode()`** (`javaAppCode.ts`) says whether a method can run code of the app. A decoder that would run such code is left out, unless the hook file names it.
  - A class is one of the app if its class loader isn't the one of Android or of the WebView. Kotlin's standard library counts as known.
  - An object of a class of the app that extends one of Android is only read by its methods if the app overrides none of them.
- **`hasOwnText()`** (`javaAppCode.ts`) says whether a class has a `toString()` of its own, i.e. not only the one of `java.lang.Object`. A `Proxy` has none: its `toString()` calls the `InvocationHandler` of the app.
- **The entries of `JAVA_REGISTRY`** name fields where a getter does more than to return a value:

| Object                                        | What is read                                   | Why not the obvious way                                                                                                                                                                                                                                                               |
| --------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WebSettings`                                 | `getJavaScriptEnabledLocked()` of `AwSettings` | `setJavaScriptEnabled()` holds a lock while it waits for the main thread, and `getJavaScriptEnabled()` needs the same one: on the main thread, both would wait forever. The other getters don't need it. If a version of WebView has no such method, `javaScriptEnabled` is left out. |
| `Cipher`, `Mac`                               | The fields `provider`, `opmode`, ...           | `getProvider()` and `getIV()` choose a provider before `init()` does, by the key. It could then reject the key of the app.                                                                                                                                                            |
| `Intent`                                      | The field `mExtras`                            | `getExtras()` marks the `Bundle` of the app as copied.                                                                                                                                                                                                                                |
| A received `Bundle`                           | A copy, without the class loader of the app    | The first read unpacks it with the class loader that it has at that time. The app could no longer set another one, and unpacking runs code of the classes in it.                                                                                                                      |
| `SQLiteCursor`                                | The rows in its window                         | `getCount()` and `moveToNext()` run the query.                                                                                                                                                                                                                                        |
| `ByteBuffer`                                  | The bytes of a duplicate                       | `get()` moves the position.                                                                                                                                                                                                                                                           |
| `WeakReference`                               | `get()`                                        | The field `referent` belongs to the garbage collector. A thread that reads it at the wrong time can end the app; `get()` waits.                                                                                                                                                       |
| `JSONObject`                                  | Its map                                        | `toString()` calls that of the objects that the app has put into it.                                                                                                                                                                                                                  |
| `BluetoothDevice`, `Display`, `Configuration` | Their fields                                   | `toString()` asks the Bluetooth or the display service, or sets a field (`mLocaleList`).                                                                                                                                                                                              |

| `Context` | `getPackageName()` and `getUserId()` of the context of Android, not of a class of the app | Other getters do more: `getCacheDir()` creates the folder if it is missing. |
| `Iterator`, `InputStream` | Nothing | Their content can only be read once, and the app needs it. |

These methods run without frooky's hooks (see [Capture an Event](./events.md#capture-an-event)).

**Sources:**

- [`javaDecoderResolver.ts`](../../frooky/agent/src/android/java/decoders/framework/javaDecoderResolver.ts), [`javaMembers.ts`](../../frooky/agent/src/android/java/decoders/helpers/javaMembers.ts), [`javaAppCode.ts`](../../frooky/agent/src/android/java/decoders/helpers/javaAppCode.ts)
- [`javaRegistry.ts`](../../frooky/agent/src/android/java/decoders/framework/javaRegistry.ts), [`javaDecodingRules.ts`](../../frooky/agent/src/android/java/decoders/framework/javaDecodingRules.ts), [`javaValues.ts`](../../frooky/agent/src/android/java/decoders/helpers/javaValues.ts) (the functions of the entries)
- [`javaHookManager.ts`](../../frooky/agent/src/android/java/hook/javaHookManager.ts) (`prepareHook()`)

## Capture

A recorded call of a Java hook goes through the [common steps](./events.md#capture-an-event), in `dispatch()`, which runs every call of a hooked overload that C code hasn't [dropped](#checking-callers-in-c):

1. **Barriers** run first, e.g. the wait at `targetReady`.
2. **Re-entry guard:** a call made by frooky's own code, e.g. while decoding, runs only the original method and the observers.
3. **On enter, per hook** (`enterHook()`):
   1. the [inherited-method check](#inherited-methods)
   2. the `in` and `inout` arguments with an `argFilter`, decoded and checked against it. This comes before the `callerFilter`, as a call that C code has passed on mostly has a matching caller.
   3. the stack trace if the hook needs one or has a `callerFilter`, after checking for an [unsafe context](./native.md#unsafe-calls) once per call
   4. the other `in` and `inout` arguments
4. **The original method runs once**, for all hooks (`overload.method.apply()`). If it throws, every hook that passed its filters and has no `returnFilter` records an event with the `exception` and the `out` arguments, without a return value. The exception is thrown on to the app, which handles it itself, e.g. `Class.forName()` for a class that doesn't exist.
5. **On leave:** the observers, then per hook the return value and the `out` and `inout` arguments in the common order, then the event (`JavaHookEvent`) with the object's identity hash code as `objectId` for an instance method. A return value that is the object itself (`IsSameObject` of JNI) has a decoder of its own, see [A Java Method That Returns Its Own Object](../decoders/settings.md#objectid-follow-an-object). Whether it applies is looked up once per class.

**Source:**

- [`javaHookManager.ts`](../../frooky/agent/src/android/java/hook/javaHookManager.ts) (`dispatch()`, `enterHook()`, `leaveHook()`)

## Stack Traces

A Java hook captures Java frames only, with `javaStackTrace: true`: it runs in a JavaScript function that frida-java-bridge calls, without the CPU context of a native call, so `nativeStackTrace` gives no frames.

**During the call,** `AndroidStackTrace.build()` only creates a `Throwable`, for which ART walks the managed stack, and keeps a global reference to it. The first frame is the hooked method itself and is left out.

**The frames are read when the [event is sent](./events.md#sending-event-batches-to-the-host),** on Frida's JS thread, as their text takes several times longer than the walk and the app's thread doesn't have to wait for it. Two cases read them during the call:

- a [`callerFilter`](#caller-filters) on a stack with a method that frooky doesn't know yet
- 2,000 stacks that aren't read yet, as Android limits the global references of an app

The reference of an event that is dropped before it is sent is deleted when the event is garbage collected.

**All frames are read at once,** as the text of `Log.getStackTraceString()`, e.g. `org.owasp.mastestapp.MastgTest.mastgTest(MastgTest.kt:42)`. The `callerFilter` learns the names of methods from the same text.

Reading them as `StackTraceElement` objects would take several calls from JavaScript into Java for each frame, which is most of the time on a deep stack. Only a shown frame whose text has no file or no line, e.g. `(Native Method)`, is read from its `StackTraceElement`, once per frame text.

**Hooked callers leave no frames:** frida-java-bridge replaces a hooked method by a native copy of it, which calls the original. So the stack has a hooked caller twice, first the original with its line, then the replacement, e.g. `MastgTest.kt:-2`. frooky knows the addresses of its replacements (`isReplacementOf()`), and leaves out such a frame if the frame before it is the original. If a replacement doesn't call the original, its frame is the only one of the method and stays.

`detectUnsafeContext()` runs once per call, if a hook needs a stack trace or has a `callerFilter`. Of its [reasons](./native.md#unsafe-calls), these apply to Java hooks:

- `signal-stack`: no stack trace; a `callerFilter` drops the call.
- `linker-busy`: Java frames, once the Java stack walker is initialized at `targetReady`. `PlatformStackTrace.prepare()` resolves the methods of `Throwable`, `Log` and `StackTraceElement` then, so later walks don't need to resolve classes while another thread holds the linker's lock. Before that, a `callerFilter` drops the call.
- `before-ready`: Java frames, as the thread of a Java hook runs Java code and is attached to the Java VM.
- `low-stack` isn't checked, as a Java hook has no CPU context to read the stack pointer from.

**A Java hook gets no stack check against overflow,** as frooky can't prevent the crash: near the end of a thread's stack, e.g. deep in a recursion, ART throws a `StackOverflowError` while frida-java-bridge enters or leaves the hook, before or after frooky's code runs.

On an Android 15 x86_64 emulator, a hooked method crashed the app with up to 35KB of stack left, also when the hook only called the original method. The same call without a hook didn't crash with 11KB left.

See [Java vs. Native Stack Traces](../stack-traces.md) for what each kind of hook records.

**Sources:**

- [`androidStackTrace.ts`](../../frooky/agent/src/android/androidStackTrace.ts)
- [`unsafeContext.ts`](../../frooky/agent/src/shared/gum/unsafeContext.ts) (`detectUnsafeContext()`)

## Caching

Besides the [shared caches](./README.md#caching):

| What                                                        | Cached per                           | Where                                |
| ----------------------------------------------------------- | ------------------------------------ | ------------------------------------ |
| Class lookup                                                | class, for all hooks that name it    | `JavaHookManager`                    |
| Class loaders already searched                              | class loader                         | `JavaClassResolver`                  |
| The hooks of an overload, its observers and barriers        | overload (`ArtMethod` handle)        | `JavaHookManager` (`HookedOverload`) |
| `ClassFactory` lookups of `Class.isInstance()` and friends  | class loader                         | `JavaHookManager.prepareFactory()`   |
| Decoder of a Java object                                    | class, per parameter or return value | `BaseDecoderResolver.decoderOf()`    |
| Name of the class of a decoder's last object                | decoder, with a JNI reference to it  | `RuntimeClassName`                   |
| Superclasses, interfaces, fields and methods of a class     | class                                | `javaAppCode.ts`, `javaMembers.ts`   |
| Whether the methods of a class can run code of the app      | class                                | `runsAppCode()`, `hasOwnText()`      |
| Class wrappers of the bridge                                | class                                | `useJavaClass()`                     |
| Constants of a class for `constant` and `bitmask`           | class, pattern and type              | `classConstants()`                   |
| Methods of `Throwable`, `Log` and `StackTraceElement`       | agent, from `targetReady` on         | `AndroidStackTrace.prepare()`        |
| Frames whose text has no file or no line                    | text of the frame, up to 10,000      | `formatJavaFrames()`                 |
| Names of methods, and whether a `callerFilter` matches them | `ArtMethod`, about 10,000            | `hasMatchingCaller()`                |

**Source:** the files in the `Where` column
