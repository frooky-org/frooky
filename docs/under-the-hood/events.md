# Under the Hood: Events

What happens in a recorded call, how its event gets to the host, and how frooky reports a crash or the call with which the app ends itself. The fields of the events are in [Output Format](../output.md).

> [!NOTE]
> **Optional reading.** You don't need this page to use frooky, to write hook files or to read the output: the pages of the [documentation index](../README.md) have all you need for that.

<!-- TOC -->

- [Stack Traces](#stack-traces)
- [Collecting Events](#collecting-events)
  - [Capture an Event](#capture-an-event)
  - [Sending Event Batches to the Host](#sending-event-batches-to-the-host)
- [Crash Reporter](#crash-reporter)
- [Self-Termination Reporter](#self-termination-reporter)

<!-- /TOC -->

## Stack Traces

frooky captures a stack trace inside the hooked call, on the thread of the app. In some calls, this could crash or freeze the app. For example, a signal handler runs on a small stack of its own, which a stack walk can overflow.

So frooky first checks each call that needs a stack trace, and leaves out only the frames that are [unsafe](./native.md#unsafe-calls) to read in this call. The event says why, see [Skipped Stack Traces](../stack-traces.md#skipped-stack-traces).

The native frames come from a stack walk that starts at the registers of the call, and the Java frames from ART, the runtime of Android:

| Hook                                       | Native frames                                                                            | Java frames                                                 |
| ------------------------------------------ | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| [Native](./native.md#stack-traces)         | ✅                                                                                       | ⚠️ From [`targetReady`](./README.md#android-targetready) on |
| [Java](./java.md#stack-traces)             | ❌ Frida gives a Java hook no registers                                                  | ✅                                                          |
| [Objective-C](./objc.md#stack-traces)      | ✅ For a [swizzled](./objc.md#swizzling) method, from the registers of frooky's callback | -                                                           |
| [Swift](./swift.md#stack-traces) (preview) | ✅                                                                                       | -                                                           |

**Sources:**

- [`androidStackTrace.ts`](../../frooky/agent/src/android/androidStackTrace.ts), [`iosStackTrace.ts`](../../frooky/agent/src/ios/iosStackTrace.ts) (which frames a call gets), [`platformStackTrace.ts`](../../frooky/agent/src/shared/platformStackTrace.ts) (what both platforms share)
- [`nativeStackTrace.ts`](../../frooky/agent/src/shared/gum/nativeStackTrace.ts) (native frames), [`symbolNames.ts`](../../frooky/agent/src/shared/gum/symbolNames.ts) (their names), [`unsafeContext.ts`](../../frooky/agent/src/shared/gum/unsafeContext.ts) (the check of the call)

## Collecting Events

A hook runs on the thread of the app, and the app waits for it. So a hook only does what can't wait: it checks the filters, decodes the values before the app changes or frees them, captures the stack trace, and puts the event into a queue. Frida's JavaScript thread does the rest later.

### Capture an Event

This hook records what a library of the app reads:

```yaml
module: libc.so
hooks:
  - symbol: read
    settings: { callerFilter: { equals: libapp.so } }
    params:
      - [int, fd, { argFilter: { min: 3 } }]
      - [void *, buf, { direction: out, slice: { length: $ret } }]
      - [size_t, count]
    returns: ssize_t
```

`libapp.so` calls `read(42, buf, 512)` and gets 120 bytes:

1. **Before the call,** frooky checks the filters, the fastest one first: it compares the address of the caller, and then decodes `fd`. Only if both match, it decodes `count`, and captures a stack trace if the hook wants one.
2. **The function runs** and fills `buf`. If it calls other hooked functions, these have events of their own.
3. **After the call,** frooky decodes the return value first, as a `returnFilter` could still drop the call. Then it decodes 120 bytes of `buf`, as many as the function has returned.
4. **The event** gets the time and a number for its ID, and goes into the [queue](#sending-event-batches-to-the-host). If several hooks record the call, events with the same content [become one](./README.md#several-hooks-on-one-method-or-function).

[Hook Execution](../performance.md#hook-execution) says how long each step takes. What is special about [native](./native.md#capture), [Java](./java.md#capture), [Objective-C](./objc.md#capture) and [Swift](./swift.md#capture) hooks is in their "Capture" chapters.

- **The filters of a Java hook:** its `callerFilter` needs the whole Java stack, not only one address. If all hooks of the method have a `callerFilter`, [C code](./java.md#checking-callers-in-c) usually checks the callers first. JavaScript checks the `argFilter` before the callers, as reading the stack takes longer, and decodes the other arguments last.
- **[`set`](./README.md#set-values) comes last,** before the call and after it. So the events of all hooks have what the caller passed and what the function returned.
- **Re-entry guard:** to decode a value, frooky calls functions that can be hooked too, e.g. `entrySet()` for a Java map, `-description` for an Objective-C object, or `readlink()` for a file descriptor on Android. Such a hook would call itself until the stack overflows. So no hook runs while its thread is in frooky's own code. [`session-end`](../output.md#session-end) counts these calls as `unrecorded`.
- **An error in frooky doesn't reach the app.** If a decoder fails, [the next one](./decoders.md#how-a-decoder-is-chosen) decodes the value. Any other error costs the event and is in the log, but the call goes on.
- **An exception of the method** goes on to the app, and the event has it as `exception`, with [some limits](../output.md#exceptions). Frida doesn't call the `onLeave` of a native or Objective-C hook when an exception leaves the function, so frooky has to notice it [in another way](./objc.md#exceptions).
- **Without a return value and without `out` or `inout` parameters,** a native hook has nothing to read after the call, so it records the event before it. So a function that never returns has an event too. But if it ends the process, as `exit()` does, the event is usually lost in the queue. A Swift hook does the same if the method also isn't `async` and doesn't throw.

**A hook records a call only once,** also if the method calls another overload of itself. For example, a hook on `Cipher.init` is installed on every overload. The app calls `init(int, Key)`, which calls `init(int, Key, SecureRandom)`. frooky drops the inner call and counts it as filtered.

This same-hook delegation is for Java, Objective-C and Swift hooks, and also covers a method that calls `super`. An inner call is only dropped if:

- **The same entry** of `hooks` in the hook file hooks both methods, and they have the same name. A call of a method to itself isn't dropped.
- **It is on the same thread** and on the same object, or on the same class for a static or class method. In Java, frooky compares the references and runs no code of the object, as a constructor gets one that isn't initialized yet.
- **For an `async` method of Swift,** which can go on later on another thread, the inner call is `async` too and comes from the outer one. The [async contexts](./swift.md#async-methods) of its callers show this.
- **The outer call has passed** its `callerFilter` and `argFilter`.

**Sources:**

- [`functionListeners.ts`](../../frooky/agent/src/shared/gum/functionListeners.ts) (runs the hooks of a function), [`hookManager.ts`](../../frooky/agent/src/shared/hook/hookManager.ts) (decodes the values and checks their filters)
- [`hookCodeGuard.ts`](../../frooky/agent/src/shared/hook/hookCodeGuard.ts) (the re-entry guard), [`sameHookCalls.ts`](../../frooky/agent/src/shared/hook/sameHookCalls.ts) (same-hook delegation)
- [`hookEvent.ts`](../../frooky/agent/src/shared/event/hookEvent.ts), [`baseEvent.ts`](../../frooky/agent/src/shared/event/baseEvent.ts) (the event)

### Sending Event Batches to the Host

An app can make many thousand hooked calls per second, and none of them should wait for the host. So the events wait in a queue in the memory of the app, and frooky sends many with one message:

```mermaid
sequenceDiagram
    participant H as Hook<br/>(thread of the app)
    participant Q as Queue
    participant J as Frida's<br/>JavaScript thread
    participant Host

    H->>Q: add the event
    Note over Q,J: every 100 ms, or as soon as 200 events wait
    J->>Q: take up to 200 events
    J->>Host: one text, with a line of JSON per event
    Host->>Host: write to output.ndjson,<br/>update the status bar, print (-e)
```

- **What can wait is done when the events are sent:** frooky then writes the JSON, and reads the frames of a [Java stack trace](./java.md#stack-traces). Only if several hooks record one call, it does this during the call, to compare their events.
- **On Android, a hook doesn't wake the JavaScript thread.** Frida would call `write()` of libc for this, and a hook on `write()` that reads the Java stack could then freeze the app. Instead, the JavaScript thread looks every 20 ms whether a hook has left something to do.

**An app can be faster than frooky.** Only one thread at a time can run JavaScript, so the threads of the app and the JavaScript thread share one lock. A waiting thread needs time to wake up, and until then, a busy one has taken the lock again. The others only get their turn if the busy threads pause. So frooky has these limits:

| Limit                                                                                           | Without it                                                                                       |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| frooky sends for about 5 ms, and then lets the app go on                                        | All hooked calls would wait until the queue is empty                                             |
| Once the queue is half full, each new event pauses the thread that records it for 1 ms          | A few busy threads could keep the lock until the queue is full                                   |
| Above 15,000 events per second, all threads that record pause together, for 1 ms every 20 ms    | A thread that rarely calls a hook, e.g. the UI thread, would wait much longer than the busy ones |
| A [full queue](../output.md#calls-without-an-event) drops new events, and the log says how many | The app could run out of memory, with large values also after a few events                       |

**The host** adds the [names of Apple's enums](./decoders.md#names-of-apples-enums) and writes the batch to the output file. With `-e`, another thread [prints the events](../output.md#printing-events-to-the-terminal), so that a slow terminal doesn't hold up the file. It prints up to 50 events at once, as many small writes would keep Python's interpreter lock from the thread that writes the file.

**The [session records](../output.md#session-records)** are in the same file. The `hook` records come from the agent, in the same queue as the events, but are never dropped. The host writes the others:

- **`session-start`** once the agent runs, as only the agent can name an app that contains Frida Gadget.
- **`hook-file`** before the agent gets the file, so that the records of its hooks and calls follow. The checksum is from when frooky read the file, as the file can change while the app starts.
- **`session-end`** after frooky has detached. The number of calls of each hook comes from the agent, so the host asks for it before the hooks are removed.

**Sources:**

- [`eventSender.ts`](../../frooky/agent/src/shared/event/eventSender.ts) (the queue and the pauses), [`defaultValues.ts`](../../frooky/agent/src/shared/defaultValues.ts) (the limits), [`jsThread.ts`](../../frooky/agent/src/shared/jsThread.ts) (the JavaScript thread)
- [`frookyOutput.ts`](../../frooky/agent/src/shared/output/frookyOutput.ts) (the format of the records, from which the JSON schemas are generated)
- [`hookStateEvent.ts`](../../frooky/agent/src/shared/event/hookStateEvent.ts), [`skippedHooks.ts`](../../frooky/agent/src/shared/hook/skippedHooks.ts) (the `hook` records), [`session_records.py`](../../frooky/runner/session_records.py) (the records of the host)
- [`messages.py`](../../frooky/runner/messages.py) (what the host does with a message), [`output.py`](../../frooky/runner/output.py) (the output file), [`feed.py`](../../frooky/runner/feed.py) (the terminal)

## Crash Reporter

If native code crashes the app, the question is whether a hook is the reason. Frida's own crash report doesn't name hooks, and is empty for some crashes, e.g. if ART aborts after an error in JNI. So frooky has a crash reporter of its own, on Android and on iOS.

**On Android, it listens at the handler that writes Android's own crash report** (`debuggerd_signal_handler()` in `linker64`), which only runs when the app really crashes ([`androidCrashHandler.ts`](../../frooky/agent/src/shared/gum/androidCrashHandler.ts)). Frida's handler (`Process.setExceptionHandler()`) would also see each signal that ART deals with itself, for example:

- ART doesn't check each reference for `null`: it lets the access fail, and turns the signal into a `NullPointerException`.
- Since Android 15, the garbage collector moves objects while the app runs. A thread that uses one meanwhile gets a signal, also in a function such as `memcpy()`: hundreds in each collection.

**On iOS, Frida's handler sees each exception first,** also one that the app handles itself.

Both run on the stack of the signal handler, usually 32 KB, or what is left of it. So the reporter first only compares addresses, for which it needs no memory. No hook records what it calls itself, e.g. `read()`, as this would overflow the stack:

| Exception                                               | Reported                                                |
| ------------------------------------------------------- | ------------------------------------------------------- |
| An abort, an illegal instruction or an arithmetic error | Always                                                  |
| An access violation                                     | Only if the code that failed is in a module with a hook |

It only walks the stack for an exception that it reports. The report has up to 16 frames, some of which can be wrong, as they come from Frida's [fuzzy backtracer](./native.md#how-native-stack-traces-are-captured).

**For example,** a hook has a wrong `offset`, and changes code in the middle of a function of `libfoo.so`. The app calls this function and crashes in it. `libfoo.so` has a hook, so frooky reports the crash. It [names this hook](../app-stability.md#if-the-app-is-slow-freezes-or-crashes), as the address of the hook has the same symbol as the frame.

- **Code outside of all modules** counts too if it belongs to a hook: the start of frooky's callback for a [swizzled](./objc.md#swizzling) method, and the bytes that a hook has changed in a method that a script has created.
- **Java hooks don't count:** they run in `libart.so`, in Frida and in compiled Java code. ART causes and handles access violations there itself, and frooky would report those.
- **Only the first exception is reported.** The handler always passes it on to ART or the system, and can't know whether the app survives. So the host only shows the report if the app has really ended.
- **On iOS, the first one can be harmless:** hooks are often in frameworks of the system, e.g. Foundation, which can handle an access violation themselves. frooky then reports this one, and no later crash.
- **There is no handler under V8.** It would make a hook on e.g. `strlen` crash the app with a `SIGTRAP` in Frida's agent, even if nothing calls the hook.

**Sources:**

- [`crashReporter.ts`](../../frooky/agent/src/shared/crashReporter.ts) (the handler), [`hookedCodeIndex.ts`](../../frooky/agent/src/shared/gum/hookedCodeIndex.ts) (what belongs to a hook)
- [`nativeHookManager.ts`](../../frooky/agent/src/shared/native/hook/nativeHookManager.ts), [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts), [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts) (what each hook adds to it)
- [`session_end.py`](../../frooky/runner/session_end.py) (what the host shows)

## Self-Termination Reporter

An app that finds Frida often ends itself. The reason is then lost, and so are the events that still wait in the queue. So with `-v` or `-vv`, frooky also hooks the [functions that end a process](../app-stability.md#if-the-app-ends-itself), e.g. `kill()` and `exit()`, before it loads the hook files. The hook lets the app end a little later:

```mermaid
sequenceDiagram
    participant App as Thread of the app
    participant K as frooky's hook<br/>on kill()
    participant J as Frida's<br/>JavaScript thread
    participant Host

    App->>K: kill(own process, SIGKILL)
    K->>K: does this end the app?<br/>capture the stack
    K->>J: the call and its stack trace
    J->>Host: log messages, waiting events, the report
    Host-->>J: received
    J-->>K: go on, after 500 ms at the latest
    K->>App: the original kill() ends the app
```

- **The hook is C code,** as an app can fork, and the child process only has the thread that forked. If another thread held the JavaScript lock at this moment, nothing in the child gives it up, and a hook in JavaScript would hang. So the C code drops the calls of a child.
- **It also drops** calls for another process, and those with a signal that usually doesn't end an app.
- **The wait is in C too.** The report is sent with a timer, and Frida only starts a timer once the JavaScript code that set it has returned. A hook that waits in JavaScript would hold up its own report.
- **The native frames** come from the frame pointers on the stack, as C code can't pass on the registers in the form that Frida's backtracer needs. Frames of ART are left out: they only lead to the Java stack, and the first lookup of a name takes very long.
- **Each signal is reported once, and so is an exit,** as one function calls the next one, e.g. `raise()` calls `tgkill()`.

**On an iPhone without a jailbreak,** frooky [can't compile C code](./runtime.md#compiled-c-code), so the hook is in JavaScript. This is safe, as an app can't fork there. A nested callback sets the timer, so that Frida starts it while the hook still waits. The hook waits in short sleeps, which give the lock to the thread that sends the report.

There, the hook only sees calls through the imports of the app's own binaries, see [Missing Events](../ios.md#missing-events).

**Sources:**

- [`selfTermination.ts`](../../frooky/agent/src/shared/gum/selfTermination.ts) (the hook)
- [`runner.py`](../../frooky/runner/runner.py) (logs the report and confirms it)
