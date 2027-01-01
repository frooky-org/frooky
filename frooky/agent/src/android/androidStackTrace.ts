import Java from "frida-java-bridge";
import { LimitedMap } from "../shared/cache";
import { nativeStackFrames } from "../shared/gum/nativeStackTrace";
import type { CallerFilter, HookSettings } from "../shared/frookySettings";
import type { HookStackTrace, PlatformStackTrace, StackTraceRequest, UnsafeContext } from "../shared/platformStackTrace";
import { compileCallerFilter } from "../shared/hook/callerFilter";
import { enterHookCode, leaveHookCode } from "../shared/hook/hookCodeGuard";
import { FilterMismatchError } from "../shared/utils";
import { hasMatchingCaller } from "./java/javaCallerFilter";
import { hasFrameOfNativeMethod, isReplacementOf, rememberNativeThreadState } from "./java/javaBridgeWorkarounds";
import { captureThrowable, isExceptionPending, stackMethods, stackTraceText } from "./java/jni";

// The stack as `Throwable.printStackTrace()` writes it, one `<class>.<method>(<file>:<line>)` per frame, innermost first.
// Reading it as one text takes one call into Java, its elements take several calls for each frame.
// `hookFrames` are the indices of those that only a hook has put there.
type JavaStack = { throwable: NativePointer; frames: string[]; hookFrames?: ReadonlySet<number> };
type FrameRange = { first: number; count: number };

const FRAME_SEPARATOR = "\n\tat ";
const FRAME_WITH_LINE = /^([^(]+)\((?:Unknown Source|(.*)):(\d+)\)$/s;

// Frames whose text leaves out the file or the line, e.g. `(Native Method)`. Both are the same for every call.
const MAX_CACHED_FRAMES = 10_000;
const elementFrameCache = new LimitedMap<string, string>(MAX_CACHED_FRAMES);

// Stacks that are captured but not read yet, each a global reference, of which Android allows ~50,000 per app.
const MAX_UNREAD_STACKS = 2000;
const unreadStacks = new Set<number>();
let lastStackNumber = 0;

let javaWalkReady = false;

export function formatStackTraceElement(element: Java.Wrapper): string {
  const className: string = element.getClassName();
  const methodName: string = element.getMethodName();
  const fileName: string = element.getFileName() ?? "";
  const lineNumber: number = element.getLineNumber();
  return `${className}.${methodName} (${fileName}:${lineNumber})`;
}

export function readJavaStack(throwable: NativePointer): JavaStack {
  // First, as reading the text clears them.
  const methods = stackMethods(throwable);
  const frames = stackTraceText(throwable).trimEnd().split(FRAME_SEPARATOR).slice(1);
  if (methods?.length !== frames.length) return { throwable, frames };
  const hookFrames = methods.flatMap((method, i) => (i > 0 && isReplacementOf(method, methods[i - 1]) ? [i] : []));
  return { throwable, frames, ...(hookFrames.length > 0 && { hookFrames: new Set(hookFrames) }) };
}

// Uses Java.vm.perform(), not Java.perform(), which queues until the app's class loader is set.
function withJavaVm<T>(fn: () => T): T | undefined {
  let result: T | undefined;
  try {
    Java.vm.perform(() => (result = fn()));
  } catch (_) {}
  return result;
}

// The caller must be attached to the VM.
function captureJavaStack(): NativePointer | undefined {
  const throwable = withJavaVm(captureThrowable);
  if (throwable) javaWalkReady = true;
  return throwable;
}

function release(throwable: NativePointer): void {
  withJavaVm(() => Java.vm.getEnv().deleteGlobalRef(throwable));
}

// The last stack captured so far. While an older one is unread, the methods on it must stay in memory, also unhooked ones.
export function currentStackNumber(): number {
  return lastStackNumber;
}

export function areStacksRead(upTo: number): boolean {
  const oldest = unreadStacks.values().next();
  return oldest.done === true || oldest.value > upTo;
}

// Reads the frames only when the event is sent, as their text takes much longer than capturing the stack. Meanwhile the
// Java code that writes it runs without the JavaScript lock, and the app's thread doesn't wait for it.
function readLater(readStack: () => JavaStack, throwable: NativePointer, range: FrameRange, rest: Omit<HookStackTrace, "java">): HookStackTrace {
  const stackNumber = ++lastStackNumber;
  unreadStacks.add(stackNumber);
  const discard = () => {
    if (unreadStacks.delete(stackNumber)) release(throwable);
  };
  let frames: string[] | undefined;
  const stackTrace: HookStackTrace = {
    get java() {
      if (!frames) {
        // A hook on a method that reads the stack would otherwise create another event for every event it sends.
        const tid = enterHookCode();
        try {
          frames = withJavaVm(() => formatJavaFrames(readStack(), range)) ?? [];
        } finally {
          if (tid !== undefined) leaveHookCode(tid);
        }
        discard();
        Script.unbindWeak(weakRef);
      }
      return frames;
    },
    ...rest,
  };
  // An event can also be dropped before it is sent.
  const weakRef = Script.bindWeak(stackTrace, discard);
  return stackTrace;
}

export function formatJavaFrames({ throwable, frames, hookFrames }: JavaStack, { first, count }: FrameRange): string[] {
  let elements: Java.Wrapper[] | undefined;
  const indices: number[] = [];
  for (let i = first; i < frames.length && indices.length < count; i++) if (!hookFrames?.has(i)) indices.push(i);
  return indices.map((i) => {
    const frame = frames[i];
    const [, method, fileName = "", line] = FRAME_WITH_LINE.exec(frame) ?? [];
    if (line !== undefined) return `${method} (${fileName}:${line})`;
    let formatted = elementFrameCache.get(frame);
    if (formatted === undefined) {
      Java.vm.perform(() => {
        elements ??= Java.cast(throwable, Java.use("java.lang.Throwable")).getStackTrace() as Java.Wrapper[];
        formatted = formatStackTraceElement(elements[i]);
      });
      elementFrameCache.set(frame, formatted!);
    }
    return formatted!;
  });
}

function passesCallerFilter(throwable: NativePointer, callerFilter: CallerFilter, readStack: () => JavaStack): boolean {
  const matcher = compileCallerFilter(callerFilter);
  const found = withJavaVm(() => hasMatchingCaller(throwable, matcher, () => readStack().frames));
  // Undefined if the stack could not be read.
  return found !== undefined && found !== matcher.negated;
}

export const AndroidStackTrace: PlatformStackTrace = {
  // Pre-resolve the classes and methods of a walk so later walks don't need the linker lock.
  prepare() {
    if (!Java.available) return;
    withJavaVm(rememberNativeThreadState);
    if (javaWalkReady) return;
    const throwable = captureJavaStack();
    if (!throwable) return;
    withJavaVm(() => {
      stackMethods(throwable);
      readJavaStack(throwable);
    });
    try {
      Java.vm.perform(() => {
        Java.cast(throwable, Java.use("java.lang.Throwable")).getStackTrace();
        const stackTraceElement = Java.use("java.lang.StackTraceElement");
        void stackTraceElement.getClassName;
        void stackTraceElement.getMethodName;
        void stackTraceElement.getFileName;
        void stackTraceElement.getLineNumber;
      });
    } catch (_) {}
    release(throwable);
  },

  build(settings: HookSettings, request: StackTraceRequest): HookStackTrace {
    const { maxStackFrames: limit, nativeStackTrace, javaStackTrace, callerFilter } = settings;
    const { ctx, unsafeContext } = request;
    const filterCallers = request.isJavaHook && callerFilter !== null;
    const wantsNativeFrames = nativeStackTrace && ctx !== undefined && limit > 0;
    const wantsJavaFrames = javaStackTrace && limit > 0;

    if (!wantsNativeFrames && !wantsJavaFrames && !filterCallers) {
      return { java: [], native: [] };
    }

    if (unsafeContext === "signal-stack" || unsafeContext === "low-stack") {
      if (filterCallers) throw FilterMismatchError.INSTANCE;
      return { java: [], native: [], skipped: unsafeContext };
    }

    const linkerBusy = unsafeContext === "linker-busy";
    // Before targetReady, a native hook can fire on a thread still attaching to the VM: tryGetEnv() returns a JNIEnv,
    // but walking its Java stack crashes the app. At `linker-busy`, only a pre-resolved walk avoids the linker lock.
    const javaBlocked = (unsafeContext === "before-ready" && ctx !== undefined) || (linkerBusy && !javaWalkReady);
    const env = javaBlocked || !Java.available ? null : Java.vm.tryGetEnv();
    // While ART sets up a new thread, it gives out a null pointer as its JNIEnv.
    const hasJavaThread = env !== null && !env.handle.isNull();
    const isCritical = hasJavaThread && !request.isJavaHook && ctx !== undefined && !hasFrameOfNativeMethod(env, ctx.sp);
    // Native code of the app can throw and then still call functions. JNI can't create an object meanwhile: ART would end a
    // debuggable app, and in any other one frooky would clear the exception.
    const isThrowing = hasJavaThread && !isCritical && !request.isJavaHook && isExceptionPending();
    const canWalkJava = hasJavaThread && !isCritical && !isThrowing;
    if (filterCallers && !canWalkJava) throw FilterMismatchError.INSTANCE;

    const throwable = canWalkJava && (wantsJavaFrames || filterCallers) ? captureJavaStack() : undefined;
    const reason: UnsafeContext | undefined = isCritical
      ? "critical-native"
      : isThrowing
        ? "pending-exception"
        : javaBlocked
          ? unsafeContext
          : undefined;
    const skipped = wantsJavaFrames && reason ? { skipped: reason } : undefined;
    const nativeFrames = () => (wantsNativeFrames && ctx ? nativeStackFrames(ctx, limit, linkerBusy) : []);
    // Without the hooked method, as in the native stack of every other hook.
    const callers: FrameRange = { first: request.isJavaHook ? 1 : 0, count: limit };
    // Once, as the addresses of the methods are gone after the first time.
    let stack: JavaStack | undefined;
    const readStack = () => (stack ??= readJavaStack(throwable!));
    let isReadLater = false;
    try {
      if (filterCallers && !(throwable && passesCallerFilter(throwable, callerFilter, readStack))) throw FilterMismatchError.INSTANCE;
      const rest = { native: nativeFrames(), ...skipped };
      if (!throwable || !wantsJavaFrames) return { java: [], ...rest };
      isReadLater = unreadStacks.size < MAX_UNREAD_STACKS;
      if (isReadLater) return readLater(readStack, throwable, callers, rest);
      return { java: withJavaVm(() => formatJavaFrames(readStack(), callers)) ?? [], ...rest };
    } finally {
      if (throwable && !isReadLater) release(throwable);
    }
  },
};
