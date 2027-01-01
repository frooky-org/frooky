import { SameHookCalls } from "../../../shared/hook/sameHookCalls";
import type { SwiftHook } from "./swiftHook";

type Registers = Record<string, NativePointer>;
type AsyncCall = { hook: SwiftHook; instance?: string };

const MAX_ASYNC_CALLERS = 32;

const asyncContextOf = (context: CpuContext): NativePointer => (context as unknown as Registers).x22;

// The calls that an `async` call comes from, by the address of their async context. Each context starts with the one of its caller.
function* asyncCallersOf(context: CpuContext): Generator<string> {
  let caller = asyncContextOf(context);
  for (let i = 0; i < MAX_ASYNC_CALLERS; i++) {
    caller = caller.readPointer().strip();
    if (caller.isNull()) return;
    yield caller.toString();
  }
}

// What identifies a call until it ends, and the call that it comes from. While an `async` call waits, its thread runs other calls.
export const callKeyOf = ({ isAsync }: SwiftHook, { context, threadId }: InvocationContext): string =>
  isAsync ? asyncContextOf(context).toString() : String(threadId);

export const callerKeyOf = ({ isAsync }: SwiftHook, { context, threadId }: InvocationContext): string | undefined =>
  isAsync ? asyncCallersOf(context).next().value : String(threadId);

export class SwiftSameHookCalls extends SameHookCalls<SwiftHook, string> {
  private readonly asyncCalls = new Map<string, AsyncCall>();

  constructor() {
    super((a, b) => a === b);
  }

  isInner(hook: SwiftHook, { context, threadId }: InvocationContext, instance?: string): boolean {
    if (!hook.isAsync) return this.isSuppressed(threadId, hook, instance, context.sp);
    if (this.asyncCalls.size === 0) return false;
    for (const caller of asyncCallersOf(context)) {
      const outer = this.asyncCalls.get(caller);
      if (outer && outer.hook !== hook && (instance === undefined || outer.instance === undefined || outer.instance === instance)) return true;
    }
    return false;
  }

  // Returns what has to run when the call ends.
  begin(hook: SwiftHook, call: InvocationContext, instance?: string): (() => void) | undefined {
    if (!hook.isAsync) {
      const active = this.enter(call.threadId, hook, instance, call.context.sp);
      return active && (() => this.leave(active));
    }
    const [key, started] = [callKeyOf(hook, call), { hook, instance }];
    this.asyncCalls.set(key, started);
    return () => {
      if (this.asyncCalls.get(key) === started) this.asyncCalls.delete(key);
    };
  }
}
