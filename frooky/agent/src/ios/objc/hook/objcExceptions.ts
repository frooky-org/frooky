import { closeCallGroup, openCallGroup } from "../../../shared/event/callGroup";
import { stackBounds } from "../../../shared/gum/unsafeContext";
import { enterHookCode, leaveHookCode } from "../../../shared/hook/hookCodeGuard";
import { setTimeoutOnJsThread } from "../../../shared/jsThread";
import { logger } from "../../../shared/logger";
import { exceptionText } from "../decoders/objcObjects";

// Frida runs a hook when a method returns, but not when an exception leaves it. The Interceptor doesn't even run it when the
// method returns after it has caught an exception itself. So frooky keeps the running calls of hooked methods, and learns of
// each `@throw` before the stack is unwound. The stack grows down: once its thread is above a call on the stack again, the
// call has ended.

export type RunningCall = {
  // The stack pointer when the method was called.
  sp: NativePointer;
  // Runs instead of the hook's `leave`. Without an exception, the method caught it.
  ended(exception?: string): void;
};

type Throw = { threadId: ThreadId; stackEnd: NativePointer; exception: string; isCaught: boolean };

const CHECK_INTERVAL_MS = 10;
// Then only the next hooked call of the thread shows where it is.
const MAX_CHECKS = 100;

export type ThrowSource = "interceptor" | "preprocessor";

export class ObjcExceptions {
  private readonly running = new Set<RunningCall>();
  private readonly thrown = new Map<RunningCall, Throw>();
  private stopWatching?: () => void;
  private checksLeft = 0;
  private isCheckScheduled = false;

  constructor(private readonly source: ThrowSource = Process.codeSigningPolicy === "required" ? "preprocessor" : "interceptor") {}

  watch(): void {
    if (this.stopWatching) return;
    this.stopWatching = () => {};
    try {
      this.stopWatching = this.source === "interceptor" ? this.attach() : this.setPreprocessor();
    } catch (e) {
      logger.warn(`frooky doesn't record the calls of Objective-C methods that throw: ${e}`);
    }
  }

  unwatch(): void {
    this.stopWatching?.();
    this.stopWatching = undefined;
  }

  enter(call: RunningCall): void {
    if (this.thrown.size > 0) this.endBelow(call.sp);
    this.running.add(call);
  }

  // False if `ended` ran.
  leave(call: RunningCall): boolean {
    if (this.thrown.size > 0) this.thrown.delete(call);
    return this.running.delete(call);
  }

  private endBelow(sp: NativePointer): void {
    this.end(([call, { stackEnd }]) => sp.compare(call.sp) >= 0 && sp.compare(stackEnd) < 0);
  }

  private end(hasEnded: (entry: [RunningCall, Throw]) => boolean): void {
    // The calls with the same stack pointer are those of several hooks of one method.
    const endedBySp = new Map<string, [RunningCall, Throw][]>();
    for (const entry of [...this.thrown].filter(hasEnded)) {
      const sp = entry[0].sp.toString();
      endedBySp.set(sp, [...(endedBySp.get(sp) ?? []), entry]);
    }
    const tid = Process.getCurrentThreadId();
    // The innermost first, as they would have returned.
    for (const entries of [...endedBySp.values()].reverse()) {
      const grouped = openCallGroup(tid);
      for (const [call, { exception, isCaught }] of entries) {
        this.thrown.delete(call);
        this.running.delete(call);
        call.ended(isCaught ? undefined : exception);
      }
      if (grouped) closeCallGroup(tid);
    }
  }

  // The calls above `sp` get the exception only if it is thrown again, e.g. at the end of a `@finally`.
  private onCatch(sp: NativePointer, isCaught: boolean): void {
    if (this.thrown.size === 0) return;
    if (isCaught) this.endBelow(sp);
    for (const [call, thrown] of this.thrown) {
      if (sp.compare(call.sp) < 0 && thrown.threadId === Process.getCurrentThreadId()) thrown.isCaught = isCaught;
    }
  }

  private onThrow(thrown: NativePointer, sp: NativePointer): void {
    if (this.running.size === 0) return;
    // An exception in what frooky calls itself, e.g. `description`, leaves no call of the app.
    const tid = enterHookCode();
    if (tid === undefined) return;
    try {
      const stack = stackBounds();
      if (!stack) return;
      const calls = this.callsBetween(sp, stack.high);
      if (calls.length === 0) return;
      const exception = exceptionText(thrown);
      for (const call of calls) this.thrown.set(call, { threadId: tid, stackEnd: stack.high, exception, isCaught: false });
      this.checksLeft = MAX_CHECKS;
      this.scheduleCheck();
    } catch (e) {
      logger.warn(`Failed to read an Objective-C exception: ${e}`);
    } finally {
      leaveHookCode(tid);
    }
  }

  // Each running call is deeper on the stack than the one before. One that isn't has ended in a way that frooky didn't see,
  // e.g. by a C++ exception.
  private callsBetween(sp: NativePointer, stackEnd: NativePointer): RunningCall[] {
    const calls: RunningCall[] = [];
    for (const call of this.running) {
      if (call.sp.compare(sp) < 0 || call.sp.compare(stackEnd) >= 0) continue;
      while (calls.length > 0 && calls[calls.length - 1].sp.compare(call.sp) < 0) this.running.delete(calls.pop()!);
      calls.push(call);
    }
    return calls;
  }

  private scheduleCheck(): void {
    if (this.isCheckScheduled) return;
    this.isCheckScheduled = true;
    setTimeoutOnJsThread(() => {
      this.isCheckScheduled = false;
      this.checkThreads();
      if (this.thrown.size > 0 && --this.checksLeft > 0) this.scheduleCheck();
    }, CHECK_INTERVAL_MS);
  }

  private checkThreads(): void {
    if (this.thrown.size === 0) return;
    const stackPointers = new Map(Process.enumerateThreads().map(({ id, context }) => [id, context.sp]));
    this.end(([call, { threadId, stackEnd }]) => {
      const sp = stackPointers.get(threadId);
      return sp === undefined || (sp.compare(call.sp) >= 0 && sp.compare(stackEnd) < 0);
    });
  }

  private attach(): () => void {
    const onThrow = this.onThrow.bind(this);
    const onCatch = this.onCatch.bind(this);
    // Those of libobjc call these two of C++.
    const listeners = [
      attachTo("objc_exception_throw", (args, sp) => onThrow(args[0], sp)),
      attachTo("__cxa_begin_catch", (_args, sp) => onCatch(sp, true)),
      attachTo("__cxa_rethrow", (_args, sp) => onCatch(sp, false)),
    ];
    return () => listeners.forEach((listener) => listener.detach());
  }

  // For an iPhone without a jailbreak, where the Interceptor can't hook a function of iOS. Foundation has set a preprocessor
  // already, which writes the stack trace into the exception.
  private setPreprocessor(): () => void {
    const set = new NativeFunction(Module.getGlobalExportByName("objc_setExceptionPreprocessor"), "pointer", ["pointer"]);
    const onThrow = this.onThrow.bind(this);
    let next: ((thrown: NativePointer) => NativePointer) | undefined;
    const preprocessor = new NativeCallback(
      function (this: CallbackContext, thrown: NativePointer): NativePointer {
        onThrow(thrown, this.context.sp);
        return next ? next(thrown) : thrown;
      },
      "pointer",
      ["pointer"],
    );
    const previous = set(preprocessor);
    if (!previous.isNull()) next = new NativeFunction(previous, "pointer", ["pointer"]);
    return () => {
      const current = set(previous);
      if (current.equals(preprocessor)) return;
      set(current);
      logger.warn("The app has set its own preprocessor of Objective-C exceptions, so it may crash if it throws one after frooky detaches");
    };
  }
}

function attachTo(name: string, onEnter: (args: InvocationArguments, sp: NativePointer) => void): InvocationListener {
  return Interceptor.attach(Module.getGlobalExportByName(name), {
    onEnter(args) {
      onEnter(args, this.context.sp);
    },
  });
}

export const objcExceptions = new ObjcExceptions();
