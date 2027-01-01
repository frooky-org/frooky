# Under the Hood: Java Hooks

How frooky hooks methods of Java and Kotlin classes (`javaClass:` collections) on Android. What all kinds of hooks share is in [Under the Hood](./README.md), [Decoders](./decoders.md), [Events](./events.md) and [Scripts and Runtimes](./runtime.md). How to write Java hooks is in [Hook Declaration](../hook-declaration.md#java-hooks).

> [!NOTE]
> **Optional reading.** You don't need this page to use frooky, to write hook files or to read the output: the pages of the [documentation index](../README.md) have all you need for that.

<!-- TOC -->

- [Overview](#overview)
- [Life of a Hook](#life-of-a-hook)
  - [Resolve the Class](#resolve-the-class)
    - [Classes That Match a Wildcard](#classes-that-match-a-wildcard)
    - [The Classes Below a Class](#the-classes-below-a-class)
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
  - [Suspend Functions of Kotlin](#suspend-functions-of-kotlin)
- [Stack Traces](#stack-traces)
- [Caching](#caching)

<!-- /TOC -->

## Overview

ART, the Java runtime of Android, has a small structure in memory for each method, the `ArtMethod`. Among other things, it has the address of the method's code. frooky hooks a method with [frida-java-bridge](https://github.com/frida/frida-java-bridge), called the bridge on this page:

1. **The bridge copies the `ArtMethod`.** The copy, called the **replacement**, is a native method whose code is a JavaScript function.
2. **It redirects the calls of the method to the replacement.** So JavaScript gets the object and the arguments before the method runs.
3. **It doesn't redirect a call that comes from the replacement itself.** So JavaScript can call the original method, and gets its return value.

A method can only have one replacement. So one JavaScript function, the **dispatcher**, runs all hooks on a method. For example, two hook files hook `doFinal` of `javax.crypto.Cipher`:

```mermaid
flowchart LR
    app(["the app calls<br/>Cipher.doFinal"]) --> d["replacement:<br/>the dispatcher runs the<br/>hooks of both hook files"]
    d -->|once| o["the original<br/>Cipher.doFinal"]
    o -->|return value| d
    d -->|return value| app
```

For ART, each overload is a method of its own. So a hook that only names `doFinal` creates a replacement for each overload.

Most of this page is about what follows from this design: every call [enters JavaScript](#checking-callers-in-c), the replacement is on the [stack](#stack-traces) too, a thread can still be in it [after its hook is removed](#unhooking), and changing ART at runtime needs [workarounds](#workarounds-for-frida-java-bridge-and-art).

**Sources:** [`javaHookManager.ts`](../../frooky/agent/src/android/java/hook/javaHookManager.ts) (installs and removes hooks, and has the dispatcher)

## Life of a Hook

```mermaid
flowchart LR
    name(["name of a class"]) --> now{"in the default<br/>class loader?"}
    now -->|yes| method{"does it have<br/>the method?"}
    now -->|no| ready{"at targetReady: in<br/>any class loader?"}
    pattern(["wildcard or<br/>classLoader"]) --> ready
    ready -->|yes| method
    ready -->|no| waiting(["waiting"])
    waiting -->|"a new class loader<br/>has it"| method
    method -->|"with code"| hooked(["one hook per overload"])
    method -->|"interface, abstract class<br/>or includeSubclasses"| below(["also one hook per class<br/>below that has it"])
    method -->|no| missing(["not found"])
```

### Resolve the Class

A hook file only has the name of a class. But a class belongs to a class loader, and the right one may not exist yet: Android creates the one of the app while the app starts, and the app can create more later. So frooky looks at three moments, until it finds the class:

1. **Right away, in the default class loader.** While a spawned app is still paused, this one only has the classes of Android, e.g. `javax.crypto.Cipher`. In a running app, it also has those of the app.
2. **At [`targetReady`](./README.md#android-targetready), in all class loaders** that exist by then.
3. **Later, in each new class loader,** e.g. a `DexClassLoader` for a plugin. Until the app creates it, the hook is [`waiting`](./README.md#resolutions-right-away-or-later). frooky hooks the constructors of Android's class loaders. When one has run, frooky searches the new class loader and installs the hook. Only then does the app get the class loader, so no call is missed.

- **All five constructors:** a hook on the constructor of `BaseDexClassLoader` doesn't run for a `new PathClassLoader(...)`, although this is a subclass. So frooky hooks the constructors of its four subclasses too.
- **With [`classLoader`](../hook-declaration.md#class-loaders),** frooky only searches the instances of this class loader. After `targetReady`, it checks each class that one of them loads (`loadClass()`), before the app gets the class. So this also works for a class loader that doesn't extend `BaseDexClassLoader`.

#### Classes That Match a Wildcard

A pattern such as `org.example.**.HttpClient` should also match a class that the app hasn't used yet, or frooky would miss its first calls. But ART only knows the loaded classes.

A dex file, however, has the names of all its classes. So frooky compares the pattern with the names in the dex files of all class loaders, first at `targetReady`, and then of each new one. It finds e.g. `org.example.net.HttpClient`, loads the class, and installs the hooks before the app uses it.

- **Speed:** an app has tens of thousands of class names. frooky reads them once for all patterns, and rules out most of them by the fixed parts of a pattern, here `org`, `example` and `HttpClient`.
- **Classes of Android:** frooky only finds the loaded ones, as it only reads the dex files of class loaders that extend `BaseDexClassLoader`.
- **With `classLoader`,** frooky only compares the classes that an instance of it loads after `targetReady`.
- **`Java.enumerateMethods()` of Frida doesn't fit:** it only finds loaded classes, it can't search a single new class loader, and its `*` also matches dots.

#### The Classes Below a Class

For an interface such as `X509TrustManager`, an `abstract` class and [`includeSubclasses`](../hook-declaration.md#includesubclasses), frooky has to find the classes that implement or override the method. To load all classes and ask each one for its superclass and its interfaces would take long. So C code reads the dex files, which have the names of the superclass, the interfaces and the methods of each class, also of one that isn't loaded yet:

- **Classes of the app** are in the dex files of its class loaders.
- **Classes of Android** are in about 45 dex files that no class loader lists. But each loaded class points to its own one, so frooky collects them from there. A dex file of which the app has loaded no class yet isn't among them, e.g. the one of `apache-xml.jar` with Android's XML transformers. So frooky compares the sizes of the dex files with those in the files of the boot class path (`java.boot.class.path`), and opens the missing ones.

For example, `AppTrustManager` implements `X509TrustManager`, and `PinningTrustManager` extends `AppTrustManager`. The C code marks the first one, as its interface is marked, and then the second one, as its superclass is. A dex file lists each class after its superclass and its interfaces, so one pass finds them all. It takes a few milliseconds, also for the hooks of a whole file, as these share it. frooky then only loads the classes that have a `checkServerTrusted()` of their own.

- **When:** at `targetReady`, and again for each new class loader. The code of the named class doesn't wait for this: if the class is one of Android, frooky hooks it right away.
- **Without their static initializers:** the bridge initializes each class that it looks at. For an activity of an app that doesn't run yet, this can fail, e.g. as there is no `Application`, and the app then can't use the class any more. frooky leaves this step out for a class that the hook file doesn't name.
- **Classes that Java creates at runtime,** i.e. with `java.lang.reflect.Proxy`, are in no dex file, so they [aren't found](../hook-declaration.md#java-interfaces-and-abstract-classes).

The C code reads all formats of dex files: the standard one, containers with several dex files (version 041), and CompactDex.

**A new version of Android can keep its classes in another way.** A wrong read would then end the app, or find only some of the classes. So frooky checks what it relies on first:

- **The classes of ART:** the C code reads `java.util.HashMap`, and compares the result with what Java says about this class. If they differ, or if ART no longer has the function that lists its classes, frooky warns, and opens all files of the boot class path. They have the same classes, but opening them takes much longer, once per run.
- **A dex file:** frooky looks up the names of its first and its last class. If it can't read them, e.g. because the app has overwritten the header in memory, it leaves the file out and warns. It also warns if it doesn't know the version of the file.
- **A damaged dex file** that passes this check can cause an access violation in the search. Frida turns it into an error, so the app goes on, and frooky leaves out only this file, with a warning. The same happens with a file that the app has closed.

**Sources:**

- [`javaClassResolver.ts`](../../frooky/agent/src/android/java/hook/javaClassResolver.ts) (the search in the class loaders, start with `watch()`)
- [`namePattern.ts`](../../frooky/agent/src/shared/namePattern.ts) (compares names with a pattern), [`inputJavaNames.ts`](../../frooky/agent/src/shared/input/inputJavaNames.ts) (names of nested classes and arrays)
- [`javaSubclasses.ts`](../../frooky/agent/src/android/java/javaSubclasses.ts) (the subclasses and implementations in the dex files)

### Resolve the Method

A hook such as `- doFinal` doesn't say which parameters the method has, but ART knows them. So frooky installs one hook per overload, with the types of its parameters and its return value.

With `params`, frooky only hooks the overload with these types, also if ART writes them in another way: `byte[]`, `String` and `ClipData.Item` are `[B`, `java.lang.String` and `android.content.ClipData$Item` at runtime.

**The compiler of Kotlin changes some functions,** and frooky undoes three of these changes, so that a hook file can declare them [as in Kotlin](../hook-declaration.md#kotlin-functions):

- **A hash in the name,** e.g. `login-a1B2c3D` for `login(UserId)`. At runtime, a value class is only the value that it holds, so `login(UserId)` and `login(Email)` would both be `login(String)`. The [hash](https://kotlinlang.org/docs/inline-classes.html#mangling) tells them apart. No name in Java has a `-`, so frooky can't confuse them with other methods. It looks for them in classes of the app only.
- **The name of the module in an `internal` function,** e.g. `login$app`. It [keeps Java code](https://kotlinlang.org/docs/java-to-kotlin-interop.html#visibility) from calling the function by accident. The compiler also writes methods with a `$` for itself, such as `login$default`, which fills in default arguments. These are `synthetic` or private, so frooky leaves them out.
- **The `Continuation` of a `suspend` function.** If no overload has the types of `params`, frooky looks for one that also has this parameter at the end.

Some methods with the right name are special:

- **A method without code,** i.e. an `abstract` one or one of an interface, can't be hooked, only the [classes that implement it](#the-classes-below-a-class). If one of them calls `super`, and the superclass implements the method too, both hooks see the call. Only the outer one records it.
- **A method that a subclass overrides** has another `ArtMethod` there, so a hook on the named class doesn't see the calls on this subclass. For an `abstract` class and with `includeSubclasses`, frooky hooks both.
- **A class can inherit the code for an interface.** For example, `SpannableString` is a `CharSequence`, but its superclass, which isn't one, has `charAt()`. frooky hooks it there, and [checks in each call](#inherited-methods) whether the object is a `CharSequence`.
- **A `default` method of an interface:** ART runs a copy of it in each class that implements the interface. The bridge doesn't list these copies, so frooky can only hook the classes that override the method.
- **A method that the compiler has added:** a class with `compareTo(User)` also gets a `compareTo(Object)`, which only calls the first one. frooky only hooks the first one, so that a call has one event, with the real types.
- **An [inherited method](#inherited-methods)** is hooked in the superclass, and a [blocked method](#danger-zone-blocked-java-methods) isn't hooked at all.

**Sources:** [`javaMethodResolver.ts`](../../frooky/agent/src/android/java/hook/javaMethodResolver.ts) (start with `resolveMethodHooks()`), [`javaTypes.ts`](../../frooky/agent/src/android/java/javaTypes.ts) (which methods a class or interface has)

### Install the Hook

The first hook on a method creates its replacement. Each further one is only added to the dispatcher, see [Several Hooks on One Method or Function](./README.md#several-hooks-on-one-method-or-function).

frooky also runs code of its own in a few methods: it [searches](#resolve-the-class) a new class loader after its constructor, and holds the main thread back at [`targetReady`](./README.md#android-targetready). The dispatcher runs this code too. So a hook file can still hook the constructor of `dalvik.system.DexClassLoader`, e.g. to record which files an app loads.

If a [`-l` script](./runtime.md#user-scripts) replaces the same method, the later replacement takes the place of the earlier one. frooky warns about it.

**Sources:** [`javaHookManager.ts`](../../frooky/agent/src/android/java/hook/javaHookManager.ts) (start with `installHooks()`)

### Workarounds for frida-java-bridge and ART

The first three lists have bugs that a plain Frida script can have too, e.g. one whose hook only calls the original method. The source file explains the cause of each one, proposes a change of the bridge, and links the pull request if there is one.

**Devices with the same version of Android can have different builds of ART,** as Google updates it on its own, and a vendor can change it. frooky finds most of what it needs at runtime. It checks the rest before the first Java hook, and warns with the version of ART and what can happen:

- **Functions of ART** that some workarounds call. Without one of them, frooky leaves out the workaround.
- **The flags of a method,** e.g. the one of a method that is built into ART. frooky compares those of `Integer.bitCount()` and `Optional.get()` with what it expects.
- **A hook itself:** frooky hooks `OptionalLong.equals()`, which hardly any app uses, calls it from Java, and removes the hook again.

These checks can't find every difference, so a build without a warning can still have problems.

**When a hook is installed or removed:**

- **The first hook of an app** (seen on Android 12, possible on all versions): the app crashes if the garbage collector moves objects meanwhile, as the bridge only watches the collector from this hook on. frooky first hooks a method that nothing calls, and then waits until no garbage collection runs.
- **Other threads that run Java code meanwhile:** the app can crash, above all on ARM64 when a hook is removed or frooky stops. The bridge changes the first bytes of ART's own code and of compiled methods, through which these threads run. frooky lets ART suspend them for each change, as it does for a garbage collection.
- **A static method** (ARM64, seen on Android 15): its hook gets lost if the class was initialized just before, as ART completes this later, for many classes at once. frooky lets ART complete it first, which runs no code of the app.
- **A method of which ART has a special version** (Android 15 and later), i.e. one that is built in (an intrinsic, e.g. `String.equals()`) or marked as precompiled: a call overflows the stack, or the compiler of ART crashes. frooky removes these marks while the method is hooked.
- **A garbage collection that compacts the memory** (Android 15 and later): installing or removing a hook can fail meanwhile (`access violation`), as Frida takes a signal from ART that comes with the first access to an `ArtMethod`. So frooky first lets `memcpy()` of the system read it, in a way that ART gets the signal.
- **Methods that share machine code** (since version 7.1.0 of the bridge): this code is damaged if their hooks aren't removed in reverse order. frooky counts the hooks on it, changes it for the first one, and restores it after the last one.
- **A hook that fails halfway** leaves an incomplete replacement, and removing this one can fail too. frooky reverts what was installed.
- **A thread that is still in a removed hook** crashes the app, see [Unhooking](#unhooking).
- **`StringBuilder.append()` and `toString()`:** a hook on them calls itself until the stack overflows, as the bridge uses a `StringBuilder` when it needs a method for the first time. frooky uses the methods that every hook needs once before that.

**When frooky looks for classes and methods:**

- **The first class lookup in an app that starts** (ARM64, seen on Android 16) fails with an access violation, and a later one crashes the app. While the bridge loads ART's JVMTI plugin, Frida takes the signal with which ART suspends threads (from a read of address 0). frooky loads the plugin first, also before `-l` scripts, so that ART gets the signal.
- **The list of all loaded classes** (Android 15) can hang the app, as the bridge creates a Java text for each name while it holds a lock of ART. The garbage collector or a thread that loads a class can wait for this lock. frooky reads the names without creating Java objects.
- **The list of all class loaders** (seen on Android 15 and 16) can end the app with `SuspendAll timeout`, if a garbage collection suspends all threads at the same moment. The bridge suspends them too, but from a thread that ART counts as running Java code, so both wait for each other. frooky suspends them from a thread that runs native code, which ART doesn't wait for, and only while no garbage collection runs. This also holds for `Java.enumerateClassLoaders()` in a `-l` script with a bridge.
- **Any use of an array class** (API 36.1), e.g. of `String[]`, or reading a field with such a type: the app crashes. To initialize a class, the bridge asks ART for a field that doesn't exist, and this version of ART crashes on this question if the class is an array. An array has nothing to initialize, so frooky leaves the question out. This also holds for a `-l` script with a bridge.
- **Classes of some class loaders,** e.g. of a `PathClassLoader` without a parent: reading e.g. their interfaces fails with a `ClassNotFoundException`. frooky uses the `java.lang.Class` of the default class loader for it.
- **A parameter of a class that the app doesn't have,** e.g. of an optional library: ART ends the app if a constructor of the hooked class or an overload of the hooked method has one. frooky only skips this overload, or the hook on the constructors.

**In the calls of a hooked method:**

- **A method that has a generic parameter and returns an array of a primitive type,** e.g. `int[] convertToIntArray(List<Integer>)`, crashes the app, as the bridge gives this array type a wrong name. frooky corrects it.
- **Texts:** the bridge cuts each `String` at its first NUL character, and the method doesn't run if an argument has half a surrogate pair, e.g. a text that was cut inside an emoji. frooky passes such texts on by their UTF-16 code units.
- **The constructor of an inner class with a generic parameter,** e.g. of `TreeMap.EntryIterator`, doesn't run, and the app goes on with an object whose fields aren't set. The bridge misses the parameter with the outer object, so frooky makes it read all parameters.
- **A method that returns objects** can end the app if it is called without a break. The bridge creates a global reference for each object, and frees it only once the JavaScript thread has time, but ART only has room for 51,200. frooky passes the object on with a reference that ends with the call.
- **An exception whose `toString()` returns null or throws:** ART ends the app if the method throws it. frooky uses the name of its class instead.

**Only relevant for frooky.** A plain script doesn't get there, as `Java.use()` initializes each class:

- **A class that ART hasn't verified yet** (Android 12 and later), e.g. an [implementation](#the-classes-below-a-class) that isn't initialized: ART changes the entry point of its methods when it verifies the class, and the hook gets lost. frooky gives a hooked method an entry point that ART doesn't change.

**No bugs.** Here, the bridge works as designed, and frooky adds what it needs for its own purpose:

- **A class without its static initializer:** the bridge initializes each class that a script uses, so that the script can read its static fields. frooky also looks at classes that no hook file names, and [leaves these uninitialized](#the-classes-below-a-class).
- **An overload that only a superclass declares,** e.g. `read(byte[])` of `BufferedInputStream`: the bridge stops at the first class that has a method of this name. frooky looks in the superclasses too.
- **The ids of fields and methods,** also of hidden ones: the bridge has them, but no public function that returns them. frooky reads its internal list.
- **Thousands of hooks for one pattern or interface:** the bridge creates a global reference for each method that it looks at, and frees it only once the JavaScript thread is idle. ART ends an app with more than 51,200 of them, so frooky only lets the bridge look at the methods that match.
- **An object that is only needed during a call:** the bridge creates a global reference, and the threads of the app wait while it is deleted. frooky uses the reference of the call instead.
- **A fast first hook,** as threads that call the method wait for it: the bridge searches about 15,000 symbols of `libart.so` for two functions (four before Android 14). frooky looks them up by their names, which takes less time.
- **An array of objects after the call:** the bridge gives a hook a copy from before the call. For `direction: out` and `inout`, frooky reads the array itself.
- **The memory of an object,** which the garbage collector can move meanwhile: the bridge has a function that prevents this, but it isn't public. frooky uses it.

**Sources:** [`javaBridgeWorkarounds.ts`](../../frooky/agent/src/android/java/javaBridgeWorkarounds.ts), [`artChecks.ts`](../../frooky/agent/src/android/java/artChecks.ts) (the check before the first hook)

### Timing

A Java hook itself never waits for [`targetReady`](./README.md#android-targetready). Only the [search for its class](#resolve-the-class) can. So a class of Android with its exact name, e.g. `javax.crypto.Cipher`, is hooked right away, while a spawned app is still paused. With a wildcard or a `classLoader`, a class of Android has to wait too, as frooky then searches all class loaders. The same holds for the subclasses of a class.

[Timing on Android](./native.md#timing-on-android) describes all stages of the startup.

### Unhooking

When the last hook on a method is removed, the bridge sends its calls to the original method again, and forgets the replacement. But another thread can still be in it. For example, it has called a hooked `LinkedBlockingQueue.take()`, which waits for the next element, and later returns through the replacement.

If a garbage collection of JavaScript has freed the replacement by then, the thread crashes the app. This is likely for a method that many threads call at the same time, e.g. `StringBuilder.append()`. So frooky keeps a replacement until nothing uses it:

- **No call is in it, and none has ended for 1 s.** The dispatcher counts the calls. The wait of 1 s is for a thread that is just before or after the part that is counted, e.g. as it waits for the JavaScript lock.
- **No [stack](#stack-traces) that isn't read yet can have it,** as ART looks the method up when it writes the stack as text.

If removing a replacement fails, the method keeps it. It then records nothing, and later hooks on the method use it again. When frooky [detaches](./runtime.md#detaching), it waits up to 3 s until all replacements are free. If a thread is still in one, frooky warns, as the app can then crash.

**Sources:** [`javaHookManager.ts`](../../frooky/agent/src/android/java/hook/javaHookManager.ts) (start with `unregisterHooks()`), [`javaBridgeWorkarounds.ts`](../../frooky/agent/src/android/java/javaBridgeWorkarounds.ts) (counts the calls and keeps the replacements), [`retiredCalls.ts`](../../frooky/agent/src/shared/hook/retiredCalls.ts) (when they are released)

## Filters

### Caller Filters

A [`callerFilter`](../event-filters.md#java-hooks) of a Java hook looks for a matching method on the whole Java stack of a call, not only at the direct caller. For example, this hook records when the code of the app uses a cipher, also through a library:

```yaml
javaClass: javax.crypto.Cipher
hooks:
  - method: init
    settings:
      callerFilter: { startsWith: com.example.app. }
```

The filter compares names, but only the text of a stack has names, and ART needs much longer to write this text than to record the stack. An app, however, calls a method from the same places again and again. So frooky learns the names once, and then only compares addresses:

1. **ART records a stack as a list of addresses,** one for the `ArtMethod` of each method. frooky creates a `Throwable` in the call, and reads the list from a private field of it.
2. **If one of the addresses is new,** frooky reads the text. It has one line per address, in the same order. So frooky then knows the names of all methods, and remembers which ones the filter matches.
3. **If it knows all addresses,** as in most calls, it doesn't need the text.

In this call, the app opens an encrypted file, and a library calls `Cipher.init`:

| Address    | Name                                     | Does the filter match?             |
| ---------- | ---------------------------------------- | ---------------------------------- |
| `0x7031a8` | `javax.crypto.Cipher.init`               | Not compared: it is the hooked one |
| `0x12f5c0` | `com.example.storage.EncryptedFile.open` | No                                 |
| `0x12f488` | `com.example.app.LoginActivity.onCreate` | Yes, so the call is recorded       |
| `0x70c2e0` | `android.app.Activity.performCreate`     | No                                 |

- **An address can belong to another method later,** e.g. after a class is unloaded. So frooky keeps the classes of all known methods loaded. It forgets all methods before it frees a replacement, and when it knows more than 10,000.
- **If a build of ART keeps the stack in another way,** the addresses would be wrong, and the filter with them. So frooky first calls a method that throws an exception, `Optional.get()`, and checks that its address is on the stack. If it isn't, frooky warns, and reads every stack as text.

#### Checking Callers in C

The check itself is quick, but getting into JavaScript isn't: Frida creates objects for each call, and only one thread at a time can run JavaScript. So to drop a call there takes nearly as long as to record it. C code checks the callers before that, which is [much faster](../performance.md#dropped-calls).

The replacement is a native method, so its `ArtMethod` has the address of the native code that ART calls. frooky puts the address of its own code there:

```mermaid
flowchart TD
    call(["ART calls the replacement"]) --> known{"in C: is every method<br/>on the stack known?"}
    known -->|yes| match{"in C: does a hook<br/>record the call?"}
    known -->|no| js["JavaScript checks the filter of each hook,<br/>and remembers the unknown methods"]
    match -->|yes| js
    match -->|no| original(["C code calls the original method,<br/>JavaScript doesn't run"])
```

**The code at this address** is a few machine instructions, which frooky writes for each hooked method. They save the registers with the arguments, and call the C code. If the call goes on to JavaScript, the registers get their values back, as if it hadn't been checked.

**The C code** creates a `Throwable`, and looks up each address on the stack in a table. For every known method, the table says which filters match it. Only JavaScript adds methods, as it reads the text of the stack. If no hook records the call, C code calls the original method, and other threads don't have to wait.

For example, a library calls `Cipher.init` 500 times on a thread of its own, always from the same place. JavaScript gets the first call, and learns which methods are on this stack. The filter matches none of them, so the C code drops the other 499.

- **JavaScript checks every call** if another hook on the method has no `callerFilter`, for a method in which frooky [runs code of its own](#install-the-hook), and for more than 32 hooks on one method.
- **A hook on the constructor of `Throwable`** doesn't call itself: while a thread creates a `Throwable` for the check, its calls go straight to the original method.
- **When a hook is removed,** the old address is written back. The instructions are never used for another method, as a thread can be about to jump to them.

**Sources:**

- [`javaCallerFilter.ts`](../../frooky/agent/src/android/java/javaCallerFilter.ts) (remembers the names of methods), [`jni.ts`](../../frooky/agent/src/android/java/jni.ts) (`stackMethods()` reads the addresses)
- [`javaNativeFilter.ts`](../../frooky/agent/src/android/java/hook/javaNativeFilter.ts) (the check in C)
- [`callerFilter.ts`](../../frooky/agent/src/shared/hook/callerFilter.ts) (compiles a filter), [`inputJavaNames.ts`](../../frooky/agent/src/shared/input/inputJavaNames.ts) (the names in a filter)

### Inherited Methods

A class that inherits a method has no `ArtMethod` of its own for it. For example, `com.example.Headers` extends `java.util.HashMap` and doesn't override `put`. frooky can only hook the `put` of `HashMap`, which runs for every `HashMap` in the app.

So in each call, frooky first asks ART whether the object is a `Headers`. If it isn't, frooky drops the call before it decodes anything, and counts it as filtered.

**This check is in C,** in the same code that [checks the callers](#checking-callers-in-c), and comes before it. An app can have thousands of `HashMap` objects and only one `Headers`, so nearly all calls are dropped. In C, a dropped call doesn't enter JavaScript, where Frida would create objects for it. If the hook has a `callerFilter` too, C code only looks at the stack for a call on a `Headers`.

**A class can have overloads of its own and inherit others.** Java keeps each method in the class that declares it, so the bridge finds only the overloads of the nearest class. frooky looks through all superclasses. It leaves out what a class below overrides, which is an overload with the same parameters.

- **If a class wildcard matches both classes,** only the superclass is hooked, as this hook already records the calls on its subclasses.
- **If a class wildcard matches several classes that inherit the same method,** they share one hook, and the C code compares the object with each of them.
- **A static method** has no object that frooky could check, so an inherited one is [skipped](../hook-declaration.md#inherited-methods).

Example: [`07_inherited_methods.yaml`](../examples/android/java/01_basic_hooking/07_inherited_methods.yaml)

### Danger Zone: Blocked Java Methods

A few Java methods break the app however they are hooked, also with a plain Frida script that only calls the original method. So frooky skips hooks on them and logs a warning. [Blocked Functions](../app-stability.md#blocked-functions) has the list with alternatives.

Most of these methods look for their caller on the stack. With a hook, they find the [replacement](#overview) there, which belongs to the same class as the hooked method. For example, `Class.forName("com.example.app.Session")` uses the class loader of its caller:

```text
Without a hook:  com.example.app.Main.start  →  Class.forName
                 The caller is Main, whose class loader finds the class

With a hook:     com.example.app.Main.start  →  replacement in java.lang.Class  →  Class.forName
                 The caller is java.lang.Class, whose class loader only has the classes of Android
```

| Method                                                | With a hook                                                                                                                                       |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Class.forName(String)`                               | It doesn't find the classes of the app (`ClassNotFoundException`)                                                                                 |
| `System.loadLibrary`, `Runtime.loadLibrary(String)`   | They don't find the libraries of the app (`UnsatisfiedLinkError`)                                                                                 |
| `System.load`, `Runtime.load(String)`                 | They load the library for the wrong class loader, so ART doesn't find the native methods of the app in it (`UnsatisfiedLinkError`)                |
| `newUpdater` of the `Atomic*FieldUpdater` classes     | It checks the access of the wrong class, and throws an `IllegalAccessException` for private fields, e.g. those of Kotlin coroutines               |
| `VMStack.getStackClass2`, `Reflection.getCallerClass` | They return the wrong caller, so e.g. `Class.forName()` doesn't find the classes of the app. On Android 15, `getCallerClass` didn't break the app |

Three methods are blocked for other reasons:

- **`java.lang.String.$init`:** ART runs each constructor of `String` as a method of `java.lang.StringFactory`, so the hook never runs. On Android 12, ART finds no such method for the hooked constructor, and ends the app.
- **`java.lang.Object.$init`** runs for every object that is created in the app, which floods the output and destabilizes ART.
- **`java.lang.Object.getClass`:** the bridge checks the type of objects with `Class.isInstance()`, which calls `getClass()` itself on Android 12 and 14. So the hook calls itself until the stack overflows. On Android 13, it didn't crash the app.

frooky checks a hook again once it has found the method, as only then it knows which class declares it. So a hook on `getClass` of `com.example.app.Session` is skipped too.

**Measured** on Android 12 and 15 (x86_64), `load` and the methods of `Runtime` only on Android 15.

**Sources:** [`javaBlockedMethods.ts`](../../frooky/agent/src/android/java/hook/javaBlockedMethods.ts) (the list), [`javaMethodResolver.ts`](../../frooky/agent/src/android/java/hook/javaMethodResolver.ts) (the second check)

## Decoders

The declared type of a Java value often says little about it, e.g. `java.lang.Object` or `java.util.Map`. But each object knows its class. So frooky asks the object, and then chooses the decoder as in [all other languages](./decoders.md):

```mermaid
flowchart LR
    value(["parameter or<br/>return value"]) --> type{"declared<br/>type"}
    type -->|"e.g. int, String,<br/>byte[], String[]"| fixed["one decoder,<br/>chosen with the hook"]
    type -->|"any other class<br/>or interface"| runtime["one decoder per class,<br/>chosen with its first object"]
```

For example, a parameter has the type `java.util.Map`. In the first call, the app passes a `HashMap`. frooky chooses a decoder for this class, and keeps it for all further calls. If the app passes a `TreeMap` later, this class gets a decoder too. [Interfaces and Superclasses](../decoders/java.md#interfaces-and-superclasses) says which known type fits a class.

- **JNI instead of the bridge:** frooky reads texts, arrays, lists and maps with JNI. The bridge takes several times as long, as it looks up the method in each call and wraps the result. frooky also only asks for the name of a class if none of the last objects had it, see [Caching](#caching).
- **References:** a thread can only have a limited number of JNI references. So frooky frees those of a value once it is decoded, and in a list or a map after every 32 elements.
- **Hidden fields:** Android hides many private fields of its classes from the reflection of an app. The bridge gets the fields from ART itself, which has all of them. So frooky can show e.g. the items of a `ClipData`.
- **Two classes of the same name** can come from two class loaders, but frooky only looks up one class for each name. ART ends the app if a field of an object is read by the wrong class. So frooky checks this first, and decodes an object of the other class as a plain `java.lang.Object`.

### Decoding Without Side Effects

A decoder must [not change what the app does](../decoders/README.md#what-is-a-decoder). But in Java, even a getter can do more than return a value: it can create something, wait for a lock or run code of the app. frooky avoids this in two ways.

**It doesn't call methods that the app has written,** except `toString()`. For example, frooky gets the entries of a `HashMap` from a method of Android. If the app has a subclass that overrides this method, frooky shows the text or the fields of the object instead, see [Classes of the App](../decoders/java.md#classes-of-the-app).

- **Which classes belong to the app:** those whose class loader isn't the one of Android or of the WebView. The standard library of Kotlin is an exception, as its code is known.
- **One overridden method is enough,** as the code of Android can call it. The `iterator()` of an `AbstractList`, for example, calls `get()` of the app.
- **A `Proxy`** passes all calls on to the `InvocationHandler` of the app, also `toString()`. So frooky shows its fields.

**It takes another way where a method of Android does more:**

| Object                                        | What frooky reads                                                           | Why not the obvious way                                                                                                                               |
| --------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WebSettings`                                 | `getJavaScriptEnabledLocked()` of WebView's own class ¹                     | `getJavaScriptEnabled()` needs a lock that `setJavaScriptEnabled()` holds while it waits for the main thread. On that thread, both would wait forever |
| `Cipher`, `Mac`                               | The fields `provider`, `opmode`, ...                                        | `init()` chooses a provider that fits the key. `getProvider()` and `getIV()` choose one before that, which could then reject the key                  |
| `Intent`                                      | The field `mExtras`                                                         | `getExtras()` marks the `Bundle` of the app as copied                                                                                                 |
| A received `Bundle`                           | A copy, without the class loader of the app                                 | The first read unpacks it. After that, the app can't set another class loader, and unpacking runs code of the classes in it                           |
| `SQLiteCursor`                                | The rows that are in memory already                                         | `getCount()` and `moveToNext()` run the query                                                                                                         |
| `ByteBuffer`                                  | The bytes of a duplicate                                                    | `get()` moves the position                                                                                                                            |
| `WeakReference`                               | `get()`                                                                     | The field belongs to the garbage collector. Reading it at the wrong time can end the app, while `get()` waits                                         |
| `JSONObject`                                  | The map with its entries                                                    | `toString()` calls that of the objects that the app has put into it                                                                                   |
| `BluetoothDevice`, `Display`, `Configuration` | Their fields                                                                | `toString()` asks the Bluetooth or the display service, or sets a field (`mLocaleList`)                                                               |
| `Context`                                     | The package name and the user id, from the context of Android that it wraps | Other getters do more: `getCacheDir()` creates the folder if it is missing                                                                            |
| `Iterator`, `InputStream`                     | Their text or their fields, as of an unknown class                          | Their methods give the content only once, and the app needs it                                                                                        |

¹ If a version of WebView has no such method, `javaScriptEnabled` is left out. The other getters that frooky calls don't need the lock.

If a method that frooky calls here is hooked itself, it runs without its hooks, see [Capture an Event](./events.md#capture-an-event).

**Sources:**

- [`javaDecoderResolver.ts`](../../frooky/agent/src/android/java/decoders/framework/javaDecoderResolver.ts) (the class of an object), [`jni.ts`](../../frooky/agent/src/android/java/jni.ts) (the direct calls of JNI)
- [`javaMembers.ts`](../../frooky/agent/src/android/java/decoders/helpers/javaMembers.ts) (fields and methods), [`javaAppCode.ts`](../../frooky/agent/src/android/java/decoders/helpers/javaAppCode.ts) (which methods run code of the app)
- [`javaRegistry.ts`](../../frooky/agent/src/android/java/decoders/framework/javaRegistry.ts) (the known types), [`javaValues.ts`](../../frooky/agent/src/android/java/decoders/helpers/javaValues.ts) (how their values are read), [`javaDecodingRules.ts`](../../frooky/agent/src/android/java/decoders/framework/javaDecodingRules.ts) (all other types)

## Capture

The [steps of a recorded call](./events.md#capture-an-event) are the same as in all hooks, only the filters have another order. What else is special:

- **Exceptions:** each hook records the exception and its `out` arguments, and frooky passes the same exception on. So the app handles it as without a hook, e.g. a `ClassNotFoundException` for an optional class.
- **A method that returns its own object,** e.g. one of a builder: its arguments already show what the call has changed. So the event has the class and the id of the return value instead of its fields, see [`objectId`](../decoders/settings.md#objectid-follow-an-object). frooky asks JNI whether both references are the same object.
- **[`set`](./README.md#set-values)** needs no change of registers or memory, as the dispatcher calls the original method itself. But the bridge throws an error in the middle of the call if a new value doesn't fit the type. So frooky checks each value first.

**Sources:** [`javaHookManager.ts`](../../frooky/agent/src/android/java/hook/javaHookManager.ts) (start with `dispatch()`), [`javaSetValue.ts`](../../frooky/agent/src/android/java/hook/javaSetValue.ts) (builds the value of a `set`)

### Suspend Functions of Kotlin

A `suspend` function that has to wait returns `COROUTINE_SUSPENDED` to its caller. The result comes later, often on another thread, as the argument of `invokeSuspend(Object)` of the `Continuation` that the caller passed. If the function itself has more to do after it waited, the code of Kotlin first calls it again, without its arguments. So that one call has one event, frooky does three things:

- **It waits for the result.** Before the function runs, frooky hooks `invokeSuspend()` of the class of this `Continuation`, once per class, and notes the call. If the function returns `COROUTINE_SUSPENDED`, the event comes with the result. A `Continuation` that the compiler of Kotlin didn't generate has no `invokeSuspend()`, so frooky hooks its `resumeWith()`.
- **It doesn't record the calls that go on with an earlier one.** Kotlin marks them with the highest bit of the field `label` of the `Continuation`, and the function makes the same check.
- **It gives up at some point.** When frooky stops or the hook is removed, it records the calls that still wait, with `COROUTINE_SUSPENDED`. It does the same with the oldest ones if more than 5,000 wait. If the app ends first, these calls have no event.

frooky keeps only a weak reference to the `Continuation`, so a coroutine that nothing continues is still garbage for the app. A `suspend` function has no [filter in C](#checking-callers-in-c), as this one couldn't tell a new call from one that goes on.

**Sources:** [`kotlinSuspendedCalls.ts`](../../frooky/agent/src/android/kotlin/kotlinSuspendedCalls.ts) (the calls that wait, and what frooky knows about a `Continuation`), [`javaHookManager.ts`](../../frooky/agent/src/android/java/hook/javaHookManager.ts) (`awaitResult()`, `recordResumedCalls()`)

## Stack Traces

A Java hook only has Java frames (`javaStackTrace: true`). For native ones, Frida needs the registers of the hooked call, which a Java hook doesn't have.

ART records a stack quickly, but needs several times as long to write it as text. So frooky splits the two:

1. **During the call,** it only creates a `Throwable`, in which ART records the addresses of the methods on the stack.
2. **When the [event is sent](./events.md#sending-event-batches-to-the-host),** it reads the text, on Frida's JavaScript thread. The thread of the app doesn't wait for it.

In three cases, frooky already reads the text during the call:

- a [`callerFilter`](#caller-filters) finds a method that frooky doesn't know yet
- [several hooks](./README.md#several-hooks-on-one-method-or-function) record the call, as frooky then compares their events
- 2,000 stacks aren't read yet: each one is a global reference, and Android limits their number

**All frames are one text** (`Log.getStackTraceString()`), as reading each frame as an object of its own (`StackTraceElement`) takes several calls into Java. frooky only does this for a frame without a file or a line in the text, e.g. `(Native Method)`, and only once.

**A caller that is hooked too** is on the stack twice, as its replacement calls the original method:

```text
org.owasp.mastestapp.MastgTest.mastgTest (MastgTest.kt:42)   the original
org.owasp.mastestapp.MastgTest.mastgTest (MastgTest.kt:-2)   its replacement, left out
```

frooky knows the addresses of its replacements, and leaves out such a frame if the original is right before it. If a replacement hasn't called the original, its frame is the only one of the method, and stays.

**In some calls, a stack walk is [unsafe](./native.md#unsafe-calls).** The four reasons for this mean less in a Java hook than in a native one:

- **`signal-stack`:** there is no stack trace, and a `callerFilter` drops the call.
- **`linker-busy`:** the same, but only until frooky has recorded its first stack, at `targetReady` at the latest. The first time, ART has to look up classes, and could wait for the lock of the linker, which another thread holds.
- **`before-ready`** doesn't matter, as a thread that calls a Java method is connected to the Java VM.
- **`low-stack`** isn't checked, as frooky doesn't know the stack pointer of the call.

**frooky can't prevent a stack overflow.** Near the end of a thread's stack, e.g. deep in a recursion, ART throws a `StackOverflowError` while the bridge enters or leaves the hook, before or after frooky's code runs.

On an Android emulator (Android 15, x86_64), a hooked method crashed the app with up to 35 KB of stack left, also if the hook only called the original method. Without a hook, the same call didn't crash with 11 KB left.

**Sources:** [`androidStackTrace.ts`](../../frooky/agent/src/android/androidStackTrace.ts) (records and reads the stack), [`unsafeContext.ts`](../../frooky/agent/src/shared/gum/unsafeContext.ts) (the unsafe calls)

## Caching

Besides the [shared caches](./README.md#caching), frooky keeps:

| What                                                                                                     | For each                             |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| The decoder of an object                                                                                 | Class, per parameter or return value |
| The names of the last eight classes of its objects                                                       | Parameter or return value            |
| The superclasses, interfaces, fields and methods of a class, and whether the methods run code of the app | Class                                |
| The constants of a class for `constant` and `bitmask`                                                    | Class, pattern and type              |
| The names of callers, and whether a `callerFilter` matches them                                          | Method, up to about 10,000           |
| Frames without a file or a line in the text                                                              | Text of the frame, up to 10,000      |
| How a `Continuation` of Kotlin gets a result                                                             | Class                                |

Most are kept for the name of a class. The constants are kept for the class itself, as another class loader, e.g. of a plugin, can have a class of the same name with other values.

**Sources:** in the order of the table, [`baseDecoderResolver.ts`](../../frooky/agent/src/shared/decoders/framework/baseDecoderResolver.ts), [`jni.ts`](../../frooky/agent/src/android/java/jni.ts), [`javaAppCode.ts`](../../frooky/agent/src/android/java/decoders/helpers/javaAppCode.ts) and [`javaMembers.ts`](../../frooky/agent/src/android/java/decoders/helpers/javaMembers.ts), [`javaConstants.ts`](../../frooky/agent/src/android/java/decoders/helpers/javaConstants.ts), [`javaCallerFilter.ts`](../../frooky/agent/src/android/java/javaCallerFilter.ts), [`androidStackTrace.ts`](../../frooky/agent/src/android/androidStackTrace.ts), [`kotlinSuspendedCalls.ts`](../../frooky/agent/src/android/kotlin/kotlinSuspendedCalls.ts)
