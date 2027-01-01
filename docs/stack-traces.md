# Stack Traces

A stack trace shows where in the app or in a library a call comes from. Stack traces are off by default, as they take time and can be unsafe in [low-level functions](./app-stability.md#low-level-functions):

```yaml
settings:
  javaStackTrace: true
  nativeStackTrace: true
  maxStackFrames: 5         # the default, separately for both stacks
```

| Setting            | Works in                                                                            | Shows                                                                                    | Format of a frame                                                                                                                                                            |
| ------------------ | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `javaStackTrace`   | **Android:** Java and native hooks                                                  | The Java methods that led to the call. None on a native thread without Java on its stack | `<class>.<method> (<file>:<line>)`. A native method has the line `-2`                                                                                                        |
| `nativeStackTrace` | **Android:** native hooks<br>**iOS:** native, Objective-C and Swift (preview) hooks | The native functions that led to the call, also Objective-C and Swift methods            | `<symbol>+<offset> (<module>:<address>)`, on iOS without the offset. Without a symbol, it starts with the offset in the module: `0x123e (libplatformApis.so:0x7ccb4015d23e)` |

A stack trace starts with the caller. The hooked method or function itself isn't in it, unlike in the stack trace of a Java exception, as the event already names it.

A native hook with both settings and `maxStackFrames: 2` (Android x86_64):

```json
{
  "stackTrace": {
    "java": [
      "org.owasp.mastestapp.MastgTest.receiveStringsJNI (MastgTest.kt:-2)",
      "org.owasp.mastestapp.MastgTest.mastgTest (MastgTest.kt:104)"
    ],
    "native": [
      "Java_org_owasp_mastestapp_MastgTest_receiveStringsJNI+0x34 (libreceiveString.so:0x7dd364d55d44)",
      "art_quick_generic_jni_trampoline+0xdc (libart.so:0x7dd36de2b5ec)"
    ]
  }
}
```

Examples: [Java](./examples/android/java/05_hook_settings/01_java_stack_trace.yaml), native on [Android](./examples/android/native/05_hook_settings/01_native_and_java_stack_traces.yaml) and [iOS](./examples/ios/native/05_hook_settings/01_native_stack_trace.yaml), [Objective-C](./examples/ios/objc/05_hook_settings/01_native_stack_trace.yaml), [Swift](./examples/ios/swift/05_hook_settings/01_native_stack_trace.yaml)

To record only the calls from a certain place, use a [`callerFilter`](./event-filters.md#filter-by-caller). It works without a stack trace.

> [!TIP]
> [Best Practices](./best-practices.md#keep-the-app-fast-and-stable) says where to turn stack traces on without slowing the app down.

## Java Stack Traces in Coroutines

A `suspend` function of Kotlin leaves the stack while it waits. When it goes on, a dispatcher of Kotlin calls it, often in another thread, and the functions that called it before aren't on the stack anymore:

```json
[
  "org.owasp.mastestapp.MastgTest$renewToken$2.invokeSuspend (MastgTest.kt:313)",
  "kotlin.coroutines.jvm.internal.BaseContinuationImpl.resumeWith (ContinuationImpl.kt:34)",
  "kotlinx.coroutines.DispatchedTask.run (DispatchedTask.kt:101)"
]
```

Here, `renewToken` has waited and then called the hooked method. Its code is in `invokeSuspend` of a nested class with its name. So a [`callerFilter`](./event-filters.md#java-hooks) for the method `MastgTest.renewToken` or its callers doesn't match, but one for the class does: `{ startsWith: org.owasp.mastestapp.MastgTest. }`.

## Native Stack Traces

A native stack trace has at most 16 frames, also with a higher `maxStackFrames`. It can only have more on an iPhone without a jailbreak, if a caller is a hooked Objective-C method.

Hooks don't change the stack traces of each other: a caller that is hooked too shows up once, as without its hook. The only exception is on Android, if a hooked Java method has called the native code: after the frames of this code, the native stack trace shows how Frida calls the method, and then ends. Use `javaStackTrace` for the Java callers.

On Android ARM64, i.e. on phones and on emulators on a Mac with Apple silicon, the native frames after the direct caller are approximate. frooky finds them by scanning the stack for return addresses, and some of them can be addresses that no call returns to. On Android x86_64 and on iOS, frooky follows the real call chain. [How Native Stack Traces Are Captured](./under-the-hood/native.md#how-native-stack-traces-are-captured) explains why.

**On an Android x86_64 emulator,** each new thread with a native stack trace leaves about one file open, until the app ends. An app can only have 32,768 open files, so after about 27,000 such threads, it can't open any more. If an app creates that many threads, record native stack traces only on a few hooks, or use an ARM64 device.

Code outside any module, such as Java code that Android has compiled or Frida's own code, has `null` as its module: `0x5002dc2c (null:0x5002dc2c)`.

## Skipped Stack Traces

In some calls, walking the stack could crash or hang the app. frooky then records the call without the unsafe frames, and `stackTrace` says why, e.g. `{ "skipped": "signal-stack" }`:

| `skipped`           | Platform     | Why walking the stack is unsafe                                                                                                                                                                                                                                                                                    | Missing                                              |
| ------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| `signal-stack`      | Android, iOS | The call runs in a signal handler, which has a small stack of its own                                                                                                                                                                                                                                              | All frames                                           |
| `low-stack`         | Android, iOS | The thread has less than 64 KB left on its stack                                                                                                                                                                                                                                                                   | All frames                                           |
| `linker-busy`       | Android      | Another thread is loading or unloading a library, and the walk could wait for it forever                                                                                                                                                                                                                           | Java frames, only shortly after the start of the app |
| `before-ready`      | Android      | A spawned app is still starting (before [`targetReady`](./hook-installation-timing.md#targetready)), and the thread may still be connecting to the Java VM                                                                                                                                                         | Java frames of native hooks                          |
| `critical-native`   | Android      | Java has called the function through a [`@CriticalNative`](https://developer.android.com/reference/dalvik/annotation/optimization/CriticalNative) method, e.g. `System.nanoTime()` or, on Android 16, `Os.getppid()`. Or the Java VM has called it itself. Java's stack then has no frame where a walk could start | Java frames of native hooks                          |
| `pending-exception` | Android      | Native code has thrown a Java exception, and goes on before it returns to Java. Creating the objects for a walk isn't allowed meanwhile                                                                                                                                                                            | Java frames of native hooks                          |

- **A `callerFilter`** of a native, Objective-C or Swift hook works in these calls too, as it needs no stack walk. A Java hook with one drops the calls whose Java stack can't be read.
- **While another thread loads a library on Android,** native frames are approximate, also without `skipped`: some can be addresses that no call returns to.
- **Java hooks don't check for `low-stack`:** near the end of the stack, the hook itself can already crash the app, [also without a stack trace](./under-the-hood/java.md#stack-traces). So don't hook a method that the app calls [recursively and very deeply](./hook-declaration.md#limits-of-java-hooks).

[Native Hooks: Stack Traces](./under-the-hood/native.md#stack-traces) in Under the Hood explains how frooky detects these calls.
