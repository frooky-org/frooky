# Under the Hood: Scripts and Runtimes

How frooky runs your own scripts, what differs between the JavaScript runtimes, which code of the agent is compiled C, and what happens when frooky detaches.

> [!NOTE]
> **Optional reading.** You don't need this page to use frooky, to write hook files or to read the output: the pages of the [documentation index](../README.md) have all you need for that.

<!-- TOC -->

- [User Scripts](#user-scripts)
- [JavaScript Runtimes](#javascript-runtimes)
- [Compiled C Code](#compiled-c-code)
- [Detaching](#detaching)

<!-- /TOC -->

## User Scripts

A [`-l` script](../cli.md#custom-scripts) can use a bridge of Frida, e.g. `Java`. Normally, each Frida script brings its own copy of a bridge. With frida-java-bridge, two copies in one app don't work: the bridge replaces methods, and each copy only knows its own replacements.

For example, a script and frooky both replace `Activity.onCreate()`, each with its own copy of the bridge. The replacement of the script calls the original method, but gets the one of frooky. This one calls the original too, and gets the one of the script again, until the stack overflows.

In a spawned app, a call of `Java.perform()` is enough for this. To wait for the app's class loader, the bridge itself replaces methods of `ActivityThread`.

So frooky runs a script with a bridge inside the agent:

1. **The host compiles each script** with Frida's compiler, without the bridges. Then it looks for one in the result: for the package, e.g. `frida-java-bridge`, or for the global, e.g. `Java`.
2. **A script with a bridge runs in the agent,** and gets the agent's bridge, whatever way it imports it. Its `console` and `send()` are its own, so that the log names the script. Its `rpc.exports` don't replace those of the agent.
3. **Any other script runs as a Frida script of its own,** with its own JavaScript lock.

A Java method still has only one replacement then, so the [later one wins](../cli.md#scripts-with-a-bridge).

**On iOS,** a script and a hook can both run on the same Objective-C method. This depends on when the script replaces it (`method.implementation = ...`):

- **While it loads:** both run. frooky installs its hooks after that, so it hooks the code of the script.
- **Later,** e.g. in a `setTimeout()`: if frooky has [swizzled](./objc.md#swizzling) the method, the script ends the hook. If frooky uses the Interceptor, the hook is on the original code, so it only runs if the script calls the original.

**Sources:** [`config.py`](../../frooky/runner/config.py) (`load_user_scripts()`, on the host), [`userScript.ts`](../../frooky/agent/src/shared/userScript.ts) (running a script in the agent)

## JavaScript Runtimes

Frida runs the agent and your scripts in QuickJS (default) or V8, see [QuickJS or V8](../cli.md#javascript-runtime-quickjs-or-v8). The code of a hook runs on the thread that called the hooked function, and uses its stack. So the runtime matters for a hook:

- **QuickJS** interprets the code on the stack of the thread, so deep JavaScript calls, e.g. while decoding nested values, use much of it. This can overflow a small stack or a signal stack.
- **V8** keeps more of its state on its own heap, and needs less of this stack. But it calls `memset` and `clock_gettime` itself while it runs a hook, so hooks on them are [blocked](./native.md#danger-zone-blocked-native-functions). The [crash reporter](./events.md#crash-reporter) is off with V8.
- **V8 in the iOS Simulator** ends the app, because of the machine code that it generates, e.g. for a regular expression. So the host asks the app whether it runs there, and then refuses to go on.

**One lock per script:** only one thread at a time runs the JavaScript of a script. Other threads that call a hooked function wait. A call of a native function gives up the lock until the function returns, unless the script asks Frida to keep it.

**Sources:** [`runner.py`](../../frooky/runner/runner.py) (V8 in the Simulator), [`nativeHookChecks.ts`](../../frooky/agent/src/shared/native/hook/nativeHookChecks.ts) (blocked functions)

## Compiled C Code

JavaScript is too slow for some tasks, and in a few places it must not run at all. There, frooky uses C code, which Frida's `CModule` compiles in the app:

| The C code                                                                                                                           | Platform     | Why not JavaScript                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------ | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Checks the `callerFilter` of native and Objective-C hooks                                                                            | Android, iOS | A dropped call that never enters JavaScript is [much faster](../performance.md#dropped-calls)                                                                         |
| Checks the `callerFilter` of Java hooks                                                                                              | Android      | The same. The bridge also doesn't have to wrap the arguments of a dropped call                                                                                        |
| Filters the calls for the [self-termination reporter](./events.md#self-termination-reporter), and waits for the host                 | Android, iOS | A forked child only has one thread. If another one held the JavaScript lock at the fork, the child would wait for it forever                                          |
| Lists the subclasses of an Objective-C class                                                                                         | iOS          | About 7 ms instead of 110 ms for 100,000 classes in the Simulator, again after each library that loads                                                                |
| Searches ART's loaded classes and the DEX files in memory for the subclasses of a Java class, or the implementations of an interface | Android      | It takes milliseconds, and loads no class and runs no static initializer                                                                                              |
| Hooks `dl_iterate_phdr()`, so that a [C++ exception](./native.md#c-exceptions-on-android) can leave a hooked function                | Android      | A C++ exception calls this function for each address on the stack. Only an address that belongs to no module enters JavaScript                                        |
| Reads the memory of a Java method right before frooky hooks it                                                                       | Android 15+  | The garbage collector can move this memory, and ART brings it back when it is read. In JavaScript, Frida takes the signal for this away from ART, and throws an error |

**On an iPhone without a jailbreak,** iOS allows no new machine code, and `new CModule()` ends the app instead of throwing an error. So frooky never calls it there, and does these tasks in JavaScript, which takes [longer](../ios.md#features-that-work-differently). The self-termination reporter is safe there, as an app can't fork.

**If compiling fails elsewhere,** JavaScript also checks the filters and lists the Objective-C subclasses. It must not do so for the self-termination reporter: frooky warns, and reports nothing.

**Sources:**

- [`cModule.ts`](../../frooky/agent/src/shared/gum/cModule.ts) (compiling C code, or an error where that isn't possible)
- In the order of the table: [`nativeFilteredListener.ts`](../../frooky/agent/src/shared/gum/nativeFilteredListener.ts), [`javaNativeCallerFilter.ts`](../../frooky/agent/src/android/java/hook/javaNativeCallerFilter.ts), [`selfTermination.ts`](../../frooky/agent/src/shared/gum/selfTermination.ts), [`objcSubclasses.ts`](../../frooky/agent/src/ios/objc/objcSubclasses.ts), [`javaSubclasses.ts`](../../frooky/agent/src/android/java/javaSubclasses.ts), [`interceptorWorkarounds.ts`](../../frooky/agent/src/shared/gum/interceptorWorkarounds.ts), [`javaBridgeWorkarounds.ts`](../../frooky/agent/src/android/java/javaBridgeWorkarounds.ts)

## Detaching

When a script ends, Frida frees its memory and its code at once. A thread of the app can still be in this code, e.g. in a hooked method that waits for data. Frida takes care of this for the Interceptor, but not for replaced Java methods and swizzled Objective-C methods. So the agent prepares the end first:

1. **Replaced methods get their original code back.** frooky then waits until no thread has been in a replacement for 1 s, but at most 3 s, see [Java Hooks](./java.md#unhooking) and [Objective-C Hooks](./objc.md#swizzling).
2. **On iOS, frooky removes what the system would still call:** its observers of loaded bundles and of exceptions.
3. **The agent sends the last events,** also those of calls that an [exception](./objc.md#exceptions) has left.
4. **The host unloads the agent.** Frida detaches all other hooks, and waits for their calls that are still running.

**The host doesn't wait forever:**

- **For steps 1 to 3, up to 13 s.** An agent that hasn't answered by then usually never will, e.g. because the app hangs inside a hook. The host warns, and stops without detaching.
- **For step 4, up to 3 s,** as all events are written by then. A call can take long, e.g. a `recv()` that waits for data. One that an exception has left can keep Frida waiting forever, as Frida only notices its end when the thread calls another hooked function further up the stack. Frida goes on in the app without the host.

**If the host is gone,** e.g. because it was killed, Frida tells the agent before it unloads it, and waits. The agent then restores the methods itself, as in step 1. Only the last events are lost.

What [`set`](./README.md#set-values) has given the app isn't taken back, and its memory stays.

**Sources:**

- [`runner.py`](../../frooky/runner/runner.py) (`_detach()`, on the host), [`FrookyAgent.ts`](../../frooky/agent/src/FrookyAgent.ts) (`prepareDetach()`, in the agent)
- [`retiredCalls.ts`](../../frooky/agent/src/shared/hook/retiredCalls.ts) (waiting until no thread is in a replacement)
