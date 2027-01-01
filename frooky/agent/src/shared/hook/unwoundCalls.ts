import { lazy } from "../cache";
import type { DecodedException } from "../decoders/framework/decodedValue";
import { closeCallGroup, openCallGroup } from "../event/callGroup";
import { stackBounds } from "../gum/unsafeContext";
import { setTimeoutOnJsThread } from "../jsThread";
import { logger } from "../logger";
import { CURRENT_PLATFORM } from "../platform";
import { enterHookCode, leaveHookCode } from "./hookCodeGuard";

// Frida runs a hook when a function returns, but not when an exception leaves it. So frooky keeps the running calls of
// hooked functions, and each platform tells it of an exception before the stack is unwound. The stack grows down: once its
// thread is above a call on the stack again, the call has ended.

// Must not refer to itself, also not through a function: QuickJS frees such an object only with its garbage collector, which
// takes longer than the hooks.
export type RunningCall = {
  // The stack pointer when the function was called.
  sp: NativePointer;
  // Of a call that runs in a NativeCallback: the context of the callback.
  callback?: CpuContext;
};

// One per hook, for all of its calls.
export type UnwindHandler<C> = {
  // Runs when the exception is thrown, as what the `out` parameters point to can be gone once frooky sees that the call ended.
  thrown?(call: C): void;
  // Runs instead of the hook's `leave`. Without an exception, the function caught it.
  ended(call: C, exception?: DecodedException): void;
};

type Throw = { threadId: ThreadId; stackEnd: NativePointer; exception: DecodedException; isCaught: boolean; handler: UnwindHandler<any> };

const CHECK_INTERVAL_MS = 10;
// Then only the next hooked call of the thread shows where it is.
const MAX_CHECKS = 100;

const parkingFunction = lazy(() => Module.findGlobalExportByName("__workq_kernreturn"));
const SYSCALL_SIZE = 16;
// WQOPS_THREAD_RETURN, WQOPS_THREAD_KEVENT_RETURN and WQOPS_THREAD_WORKLOOP_RETURN:
// https://github.com/apple-oss-distributions/xnu/blob/main/bsd/pthread/workqueue_syscalls.h
const PARKING_OPERATIONS = [0x4, 0x40, 0x100];

// iOS keeps a thread of a dispatch queue without work deeper on its stack than a call that it has just run.
function isParked({ context }: ThreadDetails): boolean {
  const parking = parkingFunction();
  const { pc, x0 } = context as Arm64CpuContext;
  if (!parking || !x0) return false;
  const offset = pc.strip().sub(parking.strip());
  return offset.compare(SYSCALL_SIZE) < 0 && PARKING_OPERATIONS.some((operation) => x0.equals(operation));
}

// Without Frida's own threads. enumerateThreads() leaves them out, but on Android, it stops each thread, and can wait up to
// 15 s for one of Frida's.
function threadsOfApp(ids: Set<ThreadId>): ThreadDetails[] {
  if (CURRENT_PLATFORM !== "android") return Process.enumerateThreads().filter((thread) => !isParked(thread));
  ids.delete(Process.getCurrentThreadId());
  return [...ids].flatMap((id) => Process.findThreadById(id) ?? []);
}

export class UnwoundCalls {
  private readonly running = new Map<RunningCall, UnwindHandler<any>>();
  private readonly thrown = new Map<RunningCall, Throw>();
  // Stays true, as a stack trace only asks whether it can skip the search.
  hasRunCallbacks = false;
  private checksLeft = 0;
  private isCheckScheduled = false;

  enter<C extends RunningCall>(call: C, handler: UnwindHandler<C>): void {
    this.endBelow(call.sp);
    if (call.callback) this.hasRunCallbacks = true;
    this.running.set(call, handler);
  }

  runningCallbacks(): CpuContext[] {
    const callbacks: CpuContext[] = [];
    for (const { callback } of this.running.keys()) if (callback) callbacks.push(callback);
    return callbacks;
  }

  // False if `ended` ran.
  leave(call: RunningCall): boolean {
    if (this.thrown.size > 0) {
      this.thrown.delete(call);
      this.end(([other, { stackEnd }]) => call.sp.compare(other.sp) > 0 && call.sp.compare(stackEnd) < 0);
    }
    return this.running.delete(call);
  }

  // For a hook that is removed, as Frida doesn't tell it any more when a running call returns.
  forget(handler: UnwindHandler<any>): void {
    for (const [call, other] of this.running) if (other === handler) this.running.delete(call);
  }

  // For the end of the session, after which no hooked call shows where its thread is.
  endThrown(): void {
    // Without a jailbreak, nothing tells frooky of a catch, so a marked call can still be running.
    if (Process.codeSigningPolicy === "required") this.checkThreads();
    else this.end(([, { isCaught }]) => !isCaught);
  }

  // Ends the calls of this thread that an exception has left, if its stack pointer is `sp`.
  endBelow(sp: NativePointer): void {
    if (this.thrown.size === 0) return;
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
    for (const entries of [...endedBySp.values()].sort(([[a]], [[b]]) => a.sp.compare(b.sp))) {
      const grouped = openCallGroup(tid);
      for (const [call, { exception, isCaught, handler }] of entries) {
        this.thrown.delete(call);
        this.running.delete(call);
        handler.ended(call, isCaught ? undefined : exception);
      }
      if (grouped) closeCallGroup(tid);
    }
  }

  // The calls above `sp` get the exception only if it is thrown again, e.g. at the end of a `@finally`.
  onCatch(sp: NativePointer, isCaught: boolean): void {
    if (this.thrown.size === 0) return;
    if (isCaught) this.endBelow(sp);
    for (const [call, thrown] of this.thrown) {
      if (sp.compare(call.sp) < 0 && thrown.threadId === Process.getCurrentThreadId()) thrown.isCaught = isCaught;
    }
  }

  // For a platform that sees every `throw`: the exception can leave all calls below which it is thrown.
  onThrow(sp: NativePointer, readException: () => DecodedException | undefined): void {
    this.addThrow(readException, (stackEnd) => this.callsBetween(sp, stackEnd));
  }

  // For a platform that only sees which calls an exception is about to leave.
  onUnwind(callSp: NativePointer, readException: () => DecodedException | undefined): void {
    this.addThrow(readException, () => [...this.running.keys()].filter((call) => call.sp.equals(callSp) && !this.thrown.has(call)));
  }

  private addThrow(readException: () => DecodedException | undefined, findCalls: (stackEnd: NativePointer) => RunningCall[]): void {
    if (this.running.size === 0) return;
    // An exception in what frooky calls itself, e.g. `description`, leaves no call of the app.
    const tid = enterHookCode();
    if (tid === undefined) return;
    try {
      const stack = stackBounds();
      if (!stack) return;
      const calls = findCalls(stack.high);
      const exception = calls.length > 0 ? readException() : undefined;
      if (exception === undefined) return;
      for (const call of calls) {
        const handler = this.running.get(call)!;
        this.thrown.set(call, { threadId: tid, stackEnd: stack.high, exception, isCaught: false, handler });
        handler.thrown?.(call);
      }
      this.checksLeft = MAX_CHECKS;
      this.scheduleCheck();
    } catch (e) {
      logger.warn(`Failed to read an exception: ${e}`);
    } finally {
      leaveHookCode(tid);
    }
  }

  // Each running call is deeper on the stack than the one before. One that isn't has ended in a way that frooky didn't see,
  // e.g. by `longjmp()`.
  private callsBetween(sp: NativePointer, stackEnd: NativePointer): RunningCall[] {
    const calls: RunningCall[] = [];
    for (const call of this.running.keys()) {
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
    const threads = threadsOfApp(new Set([...this.thrown.values()].map(({ threadId }) => threadId)));
    const stackPointers = new Map(threads.map(({ id, context }) => [id, context.sp]));
    this.end(([call, { threadId, stackEnd }]) => {
      const sp = stackPointers.get(threadId);
      return sp === undefined || (sp.compare(call.sp) >= 0 && sp.compare(stackEnd) < 0);
    });
  }
}

export const unwoundCalls = new UnwoundCalls();
