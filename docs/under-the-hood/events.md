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

Stack traces are off by default: a hook only captures them with `nativeStackTrace: true` or `javaStackTrace: true` (Java frames). Each platform has its own `PlatformStackTrace`:

| Hook kind                             | Native frames                                                           | Java frames                    | Unsafe calls checked                                                 |
| ------------------------------------- | ----------------------------------------------------------------------- | ------------------------------ | -------------------------------------------------------------------- |
| [Native](./native.md#stack-traces)    | from the call's CPU context                                             | Android, from `targetReady` on | `signal-stack`, `linker-busy` (Android), `low-stack`, `before-ready` |
| [Java](./java.md#stack-traces)        | none, a Java hook has no CPU context                                    | yes                            | `signal-stack`, `linker-busy`, `before-ready`                        |
| [Objective-C](./objc.md#stack-traces) | from the call's CPU context, or from inside the swizzled implementation | none                           | `signal-stack`, `low-stack`                                          |
| [Swift](./swift.md#stack-traces)      | from the call's CPU context                                             | none                           | `signal-stack`, `low-stack`                                          |

A stack walk runs on the app's thread, inside the hooked call, and can crash or hang the app in some calls. So frooky checks every call that needs one (`detectUnsafeContext()`) and leaves out only the frames whose walk is unsafe in that call, see [Native Hooks: Stack Traces](./native.md#stack-traces) for the reasons.

The event's `stackTrace` then gets a `skipped` field with the reason, see [Skipped Stack Traces](../filters-and-stack-traces.md#skipped-stack-traces).

Native frames are symbolized with `DebugSymbol.fromAddress()`, e.g. `-[NSURLSession dataTaskWithRequest:] (CFNetwork:0x1a2b3c)` on iOS, where Objective-C and Swift methods are native code and show up by their symbols.

**Sources:**

- [`platformStackTrace.ts`](../../frooky/agent/src/shared/platformStackTrace.ts)
- [`androidStackTrace.ts`](../../frooky/agent/src/android/androidStackTrace.ts), [`iosStackTrace.ts`](../../frooky/agent/src/ios/iosStackTrace.ts)
- [`nativeStackTrace.ts`](../../frooky/agent/src/shared/gum/nativeStackTrace.ts), [`unsafeContext.ts`](../../frooky/agent/src/shared/gum/unsafeContext.ts)

## Collecting Events

Hooks run on the app's threads, so recording a call must not wait for the host. A hook only decodes the call's values into a plain JavaScript object and adds it to a queue in the agent. Sending happens in batches, separately from the calls.

### Capture an Event

A recorded call goes through the same steps for every hook kind. Only the hooks that pass their filters get to the next step. What is special about a kind is in the "Capture" section of its page.

1. **Re-entry guard:** `enterHookCode()` marks the thread as running hook code. A hooked function or method that frooky's own code calls on this thread runs without its hooks, which would otherwise recurse until the stack overflows. Examples are `Map.entrySet()` while decoding a Java map, `-description` while decoding an Objective-C object, or `readlink` in `decoder: fd`. All hook kinds share the guard.
2. **On enter:** the filters, the `in` and `inout` arguments, and the stack trace if the hook needs one, after checking for an [unsafe context](#stack-traces):
   - **Same-hook delegation (`SameHookCalls`):** when one normalized declaration installs hooks on several overloads or subclass/superclass implementations of the same method name, an active outer call that already passed its entry filters suppresses re-entrant inner calls of that declaration on the same thread (for instance methods and constructors only when the receiver is the same object, compared via JNI `IsSameObject` on a temporary global reference in Java so uninitialized `<init>` receivers are never invoked, and by `self` pointer in Objective-C and Swift). Suppressed inner calls count as filtered before decoding arguments or walking the stack, and unwind cleanup (`finally` in Java, `leave` and `unwoundCalls.ts` on iOS) releases the active state.
   - **Native, Objective-C and Swift:** the `callerFilter`, then the arguments, decoded and checked against their `argFilter`, then the stack trace.
   - **Java:** the arguments with an `argFilter`, then the Java stack for the stack trace and the `callerFilter`, then the other arguments.
3. **The original runs:** a native function, a Swift method or an Objective-C method hooked with the Interceptor returns to the Interceptor. A Java dispatcher or a swizzled Objective-C implementation calls the original method once for all hooks.
4. **On leave:** the return value is decoded first, as an `out` argument with `slice: { length: $ret }` needs it, and checked against the `returnFilter`. Then the `out` and `inout` arguments are decoded, and the `out` ones checked against their `argFilter`.
   - A native or synchronous non-throwing Swift hook that has neither a return value nor `out` or `inout` arguments to decode records its event on enter.
5. **Event:** `addEventToLog()` gets the event (`NativeHookEvent`, `JavaHookEvent`, `ObjcHookEvent` or `SwiftHookEvent`) with the decoded values, the stack trace and the time.
   - It pushes the event to the queue of events to send, or to the [call group](./README.md#several-hooks-on-one-method-or-function) of a function with several hooks.
   - It counts the event and its decoding time on the hook, for the [hook statistics](../cli.md#hook-statistics).

**A failing decoder** drops the call with an error log, but never the app's call: the original function or method still runs and returns its value.

**What a function or method throws** is recorded in the event's `exception` field. For native functions and Objective-C, frooky has to find out itself that a call was left, see [Exceptions](./objc.md#exceptions).

**Sources:**

- [`hookCodeGuard.ts`](../../frooky/agent/src/shared/hook/hookCodeGuard.ts), [`sameHookCalls.ts`](../../frooky/agent/src/shared/hook/sameHookCalls.ts)
- [`hookManager.ts`](../../frooky/agent/src/shared/hook/hookManager.ts) (`decodeArgs()`, `decodeReturnValue()`)
- [`FrookyAgent.ts`](../../frooky/agent/src/FrookyAgent.ts) (`addEventToLog()`)

### Sending Event Batches to the Host

```mermaid
sequenceDiagram
    participant H as Hook (app thread)
    participant S as EventSender
    participant J as Frida JS thread
    participant Host

    H->>S: push(event)
    alt 200 events queued
        S->>J: schedule immediate flush
    else every 100 ms
        J->>S: flush what is queued (timer)
    end
    J->>Host: send(): one NDJSON string per batch
    Host->>Host: write to output.ndjson,<br/>update the status bar, print (-e)
```

`EventSender` buffers events in a bounded queue (up to 10,000 events, and 256 MB of text in all of them together, as an app that passes large values would otherwise fill its own memory):

- **`push()` never waits for the host:** it only adds up the lengths of the texts, which the decoders have counted (`decodedText.ts`), and never serializes or calls `send()` on the caller's thread.
- **Two triggers for a flush:** as soon as 200 events are queued, `push()` schedules a coalesced flush on Frida's JS thread, and a periodic timer flushes whatever is queued every 100 ms.
- **Expensive parts are left for the flush:** what costs time and can wait is only produced then, e.g. the text of the ID and the timestamp, the name of the hooked method and the frames of a [Java stack trace](./java.md#stack-traces).
- **Format:** each batch is one NDJSON string, one JSON object per line. A hook event writes its own line (`HookEvent.toJsonText()`): the fields that name the hooked method or function are the same for every event of a hook, so their text is only built once. Empty structural fields are left out unless the host asks to keep them (`keepEmptyFields`).
- **If sending fails,** the batch stays at the front of the queue and is retried on the next interval tick.
- **Before unload,** `FrookyAgent.prepareDetach()` flushes pending app-thread logs and remaining buffered events synchronously on the JS thread and stops the sender.

All threads share one JavaScript lock, so sending and recording take turns. These limits keep this fair when the app calls hooks faster than frooky can record or send their events:

- **A flush sends for 5 ms at most**, then lets the app's threads run and continues with the next batch, however many events are queued. The last flush before unload sends everything.
- **Once the queue is half full, every event pauses the app's thread that recorded it for 1 ms.** The pause releases the lock, so the JS thread gets to send. Without it, several busy threads can keep the lock among themselves until the queue is full.
- **If the queue still gets full,** new events are dropped and an error log says how many.
- **Above 15,000 events per second, all threads that record events pause for 1 ms every 20 ms.** A thread that waits for the lock takes longer to wake up than a busy one to take the lock again, so a thread that rarely calls a hook, e.g. the UI thread, would otherwise wait much longer than its turn.

Progress reports (at most every 250 ms), crash reports and self-termination reports are messages of their own.

**On the host,** the message handler writes every batch to `output.ndjson` as it arrives, then updates the status bar.

**With `-e`/`--print-events`,** it also queues the events for a thread of their own that prints them, so a slow terminal never holds up Frida's thread. That thread prints up to 50 events with one write, as a thread that writes to the terminal all the time keeps Python's interpreter lock from the one that writes the file (see [Printing Events to the Terminal](../output.md#printing-events-to-the-terminal)).

See [Output Format](../output.md) for the events themselves.

The [session records](../output.md#session-records) take the same way as the events, so they are in the output in the order in which things happened:

- **`hook`:** `FrookyAgent` pushes a `HookStateEvent` when it installs a hook, finds none, starts to wait for a class or module, or removes a hook of a changed hook file. Hooks that the normalization of a hook file skips report themselves (`reportSkippedHook()`). The queue never drops these records.
- **`session-start`, `hook-file` and `session-end`:** the host writes them itself.
  - `session-start` comes once the agent is initialized, as the agent describes the app if Frida only knows a Frida Gadget (`describeApp()`), and before the hook files are loaded.
  - `hook-file` comes after it for each hook file, and on a reload before the agent gets the changed file, so that the records of its hooks and calls follow. The checksum is calculated when the file is read, as it can change while the app starts.
  - `session-end` comes after the detach. For its hooks, the host asks the agent (`hookSummary()`) before the agent removes them. A session that the app ended has no agent to ask.

**Sources:**

- [`frookyOutput.ts`](../../frooky/agent/src/shared/output/frookyOutput.ts) (output record types and JSON schemas)
- [`eventSender.ts`](../../frooky/agent/src/shared/event/eventSender.ts) (event batches)
- [`hookStateEvent.ts`](../../frooky/agent/src/shared/event/hookStateEvent.ts), [`skippedHooks.ts`](../../frooky/agent/src/shared/hook/skippedHooks.ts), [`session_records.py`](../../frooky/runner/session_records.py) (session records)
- [`defaultValues.ts`](../../frooky/agent/src/shared/defaultValues.ts) (`SEND_BATCH_SIZE`, `SEND_INTERVAL_MS`, `MAX_EVENT_QUEUE_SIZE`, `MAX_EVENT_QUEUE_TEXT`, `FLUSH_BUDGET_MS`, `PAUSE_MS`, `BREAK_INTERVAL_MS`, `BUSY_EVENTS_PER_MS`, `PROGRESS_INTERVAL_MS`)
- [`entryPoint.ts`](../../frooky/agent/src/shared/entryPoint.ts) (progress, crash and self-termination messages)
- [`messages.py`](../../frooky/runner/messages.py) (agent messages, `output.ndjson`)

## Crash Reporter

`installCrashReporter()` installs Frida's exception handler (`Process.setExceptionHandler()`) when the agent starts, on both platforms.

**It has to decide fast.** The handler runs in the signal handler, usually on the thread's 32KB signal stack, for every native exception. On Android, these include the many access violations that ART raises and handles itself (implicit null and suspend checks, stack walks). So it first decides whether an exception is worth reporting, only by comparing addresses:

- **An abort, illegal instruction or arithmetic error:** always.
- **An access violation:** only if the faulting instruction is in hooked code, i.e. in a module with a native, Objective-C or Swift hook, or in a hook's code outside any module.

Only then does it walk the stack (fuzzy backtracer, up to 16 frames) and symbolize the frames. Under QuickJS, doing this first would overflow the signal stack.

Each hook manager whose hooks have native code keeps a `HookedCodeIndex` of its installed hooks (`HookManager.crashHookLookup()`), and `FrookyAgent.reportCrashes()` combines them. An index keeps the ranges of its hooked modules, counted per hook, and of its hooks' code outside these modules. They are in arrays that are updated when a hook is installed or removed, so the decision in the signal handler is a loop of address comparisons that allocates nothing.

What a hook adds:

| Hook                                         | Module                                                                       | Code of the hook                                                                                                                                           |
| -------------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native                                       | the module of the hooked function                                            | the 16 bytes the Interceptor patched                                                                                                                       |
| Objective-C, hooked with the Interceptor     | the module of the method's implementation (IMP)                              | the 16 bytes the Interceptor patched                                                                                                                       |
| Objective-C, [swizzled](./objc.md#swizzling) | the module of the method's original implementation, which the callback calls | the first 16 bytes of the `NativeCallback` the method points to, which is in no module, e.g. for a thread that jumps into a callback after it was released |
| Swift                                        | the module of the method                                                     | the 16 bytes the Interceptor patched                                                                                                                       |
| Java                                         | none                                                                         | none                                                                                                                                                       |

**Java hooks add nothing,** as a Java method has no code of its own that a fault could point to. The replacements are JavaScript that frida-java-bridge calls from ART, so their native frames are in `libart.so`, the Frida agent, and the app's compiled or JIT code. ART raises and handles access violations there itself, and taking these modules as hooked would report them.

A Java exception that a hook throws isn't a native exception at all; the host points to `adb logcat -d -b crash` for it.

**What the report has:**

- **The frames** that lie in a module or in a hook's code.
- **The installed hooks** in these modules and code (`hooks`).
- **For each frame, the hook whose function contains it:** the frame is in the hook's code, or has the same symbol as the hooked function or method implementation.
  - The symbol of the hooked function is looked up on the first crash and kept.
  - Implementations without a module, e.g. those the ObjC bridge creates for a class registered at run time, are found by their code only.

**It is sent once,** and the handler returns `false`, so ART's fault handler or the default handler still handles the exception. On iOS, a module with an Objective-C or Swift hook is often a system framework, e.g. Foundation: an access violation that is handled there is reported too, and takes the one report.

**Why not Frida's own crash report,** which comes with the `detached` signal: it is empty for some crashes, e.g. ART aborting after a JNI error, and doesn't name hooks.

Under V8, an installed exception handler makes a hook on e.g. libc's `strlen` crash the app with a `SIGTRAP` inside Frida's agent, even if the hook is never called. So the crash reporter isn't installed under V8.

**Sources:**

- [`crashReporter.ts`](../../frooky/agent/src/shared/crashReporter.ts)
- [`hookedCodeIndex.ts`](../../frooky/agent/src/shared/gum/hookedCodeIndex.ts) (hooked modules and code of one hook manager)
- [`FrookyAgent.ts`](../../frooky/agent/src/FrookyAgent.ts) (`reportCrashes()`), [`hookManager.ts`](../../frooky/agent/src/shared/hook/hookManager.ts) (`crashHookLookup()`)
- [`nativeHookManager.ts`](../../frooky/agent/src/shared/native/hook/nativeHookManager.ts), [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts), [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts) (what each hook adds to its index)

## Self-Termination Reporter

With `-v` or `-vv`, the host passes `reportSelfTermination` to `initFrookyAgent()`, and `watchSelfTermination()` attaches to the C library functions that end a process, before any hook file is loaded.

The listener is a CModule that drops three kinds of calls in native code: calls for other processes, harmless signals, and calls in a forked child. A child only has the thread that forked, so it would hang if another thread held the JavaScript lock at the fork.

For a call that ends the app:

1. **The agent captures the stack.** Frida's backtracer needs a CPU context that a CModule listener can't pass on, so the native frames come from the frame pointers. Frames of ART are left out, as they only lead to the Java stack and the first symbol lookup takes ~400 ms.
2. **It sends** pending logs, queued events and the report on Frida's JS thread.
3. **The app's thread waits** for the host's `selfTerminationReceived` message, at most 500 ms, and then goes on.

Each signal, and an exit, is reported once.

On an iPhone without a jailbreak, CModule can't compile, so the filter and the wait run in JavaScript (`watchInJs()`). The waiting thread polls with `Thread.sleep()`, which releases the JavaScript lock for the thread that sends the report. Only calls through the imports of the app's own binaries are seen there, see [frooky on iOS](../ios.md#missing-events).

**Sources:**

- [`selfTermination.ts`](../../frooky/agent/src/shared/gum/selfTermination.ts)
- [`FrookyAgent.ts`](../../frooky/agent/src/FrookyAgent.ts) (`reportSelfTermination()`)
