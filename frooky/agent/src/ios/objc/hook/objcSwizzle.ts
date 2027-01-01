import ObjC from "frida-objc-bridge";
import type { NativeCallerFilter } from "../../../shared/gum/nativeCallerFilter";
import { bitsFromNumber } from "../../../shared/gum/nativeFloatArgs";
import { swizzledStackFrames } from "../../../shared/gum/nativeStackTrace";
import { detectUnsafeContext } from "../../../shared/gum/unsafeContext";
import { countFilteredCall } from "../../../shared/hook/hook";
import { closeCallGroup, openCallGroup } from "../../../shared/event/callGroup";
import { enterHookCode, leaveHookCode } from "../../../shared/hook/hookCodeGuard";
import type { CallCounts } from "../../../shared/hook/retiredCalls";
import { RetiredCalls } from "../../../shared/hook/retiredCalls";
import { logger } from "../../../shared/logger";
import type { HookStackTrace, UnsafeContext } from "../../../shared/platformStackTrace";
import { EMPTY_STACK_TRACE } from "../../../shared/platformStackTrace";
import { originalImplementations } from "../decoders/helpers/objcAppCode";
import { canPassOnStructs, planArgPlaces } from "../objcStructs";
import { writeStruct } from "../objcBridgeWorkarounds";
import type { ObjcCallTypes, ObjcMethodSignature, StructLayout } from "../objcBridgeWorkarounds";
import type { RunningCall, UnwindHandler } from "../../../shared/hook/unwoundCalls";
import { unwoundCalls } from "../../../shared/hook/unwoundCalls";
import { describeObjcHook } from "./objcHook";
import { argSlotType, objcValueKind, planMethodArgSlots } from "../objcTypes";
import type { ObjcHook } from "./objcHook";

export type SwizzledObjcHook<C = unknown> = {
  hook: ObjcHook;
  callerFilter?: NativeCallerFilter;
  needsStackTrace: boolean;
  maxStackFrames: number;
  enterSwizzled(self: NativePointer, args: NativePointer[], buildStackTrace: () => HookStackTrace, tid: number, sp: NativePointer): C | undefined;
  leaveSwizzled(returnValue: NativePointer, call: C): void;
  releaseSwizzled?(call: C): void;
  // For a call that hook code makes.
  skipSwizzled?(self: NativePointer): void;
  unwindHandler: UnwindHandler<C>;
  // `set` writes into the arguments the original implementation is called with, and replaces its result.
  changeSwizzledArgs?(rawArgs: (NativePointer | number)[], call: C): void;
  changeSwizzledReturn?(returnValue: NativePointer | number, call: C): NativePointer | number | undefined;
};

export type SwizzleCallTypes = ObjcCallTypes & Pick<ObjcMethodSignature, "structLayouts">;

const noStackTrace = (): HookStackTrace => EMPTY_STACK_TRACE;

// With the calls of all hooks of the method.
type RunningMethod<C> = RunningCall & { calls: [SwizzledObjcHook<C>, C][] };

type SwizzledMethod<C> = CallCounts & {
  methodHandle: NativePointer;
  classHandle?: NativePointer;
  origImp: NativePointer;
  // Retained until the method is restored and no thread can still be executing inside it.
  callback: NativeCallback<NativeCallbackReturnType, NativeCallbackArgumentType[]>;
  hooks: readonly SwizzledObjcHook<C>[];
  maxFrames: number;
};

function mostStackFrames(hooks: readonly SwizzledObjcHook[]): number {
  return Math.max(0, ...hooks.map((h) => (h.needsStackTrace ? h.maxStackFrames : 0)));
}

function toCallbackType(slotType: string): NativeCallbackArgumentType {
  if (slotType === "float") return "float";
  if (slotType === "double") return "double";
  return "pointer";
}

function toReturnType(type: string): NativeFunctionReturnType {
  if (type === "void") return "void";
  return toCallbackType(argSlotType(type));
}

// A register is passed on as a whole. On the stack, an argument takes its own size, which moves the ones after it.
export function callbackArgTypes(encodedArgTypes: string[]): NativeCallbackArgumentType[] {
  const argSlots = planMethodArgSlots(encodedArgTypes);
  return encodedArgTypes.map((type, i) => {
    const slot = argSlots[i];
    const callbackType = toCallbackType(argSlotType(type));
    if (callbackType !== "pointer" || slot.kind !== "stack" || slot.byteLength === 8) return callbackType;
    return `uint${slot.byteLength * 8}` as "uint8" | "uint16" | "uint32";
  });
}

function rawToPointer(
  value: NativePointer | number | unknown[],
  fridaType: NativeCallbackArgumentType | NativeFunctionReturnType,
  layout?: StructLayout,
): NativePointer {
  if (Array.isArray(value)) return layout ? writeStruct(layout, value) : ptr(0);
  if (fridaType === "void") return ptr(0);
  if (typeof value !== "number") return value;
  return fridaType === "float" || fridaType === "double" ? bitsFromNumber(value, fridaType === "float" ? 4 : 8) : ptr(value);
}

// The types a swizzle passes a call on with, or undefined if it can't. They come from the type encoding: a declared type in
// a different register class would corrupt the call.
export function swizzleCallTypes(
  hook: Pick<ObjcHook, "encodedArgTypes" | "encodedReturnType" | "structCallTypes" | "structLayouts">,
): SwizzleCallTypes | undefined {
  const { encodedArgTypes, encodedReturnType, structCallTypes, structLayouts } = hook;
  if ([...encodedArgTypes, encodedReturnType].some((type) => objcValueKind(type).kind === "unsupported")) {
    const canPassOn = structCallTypes && canPassOnStructs(planArgPlaces(encodedArgTypes, structLayouts?.args));
    return canPassOn ? { ...structCallTypes, structLayouts } : undefined;
  }
  return { argTypes: callbackArgTypes(encodedArgTypes), returnType: toReturnType(encodedReturnType) };
}

// `add x<n>, x29, #<offset>` and `add x29, sp, #<offset>`, with any register and offset.
const ADD_TO_FRAME_POINTER = "a0 03 00 91 : e0 03 c0 ff";
const SET_FRAME_POINTER = "fd 03 00 91 : ff 03 c0 ff";
const MAX_SCANNED_BYTES = 4096;

// Whether the method has a `...`, which its type encoding doesn't say. Apple's arm64 passes these arguments on the stack, and
// `va_start()` gets their address from the frame pointer: from the offset 16 on, it is above the frame of the method.
function takesVariableArgs(implementation: NativePointer): boolean {
  if (Process.arch !== "arm64") return false;
  const code = implementation.strip();
  const find = (instruction: string): NativePointer[] =>
    Memory.scanSync(code, MAX_SCANNED_BYTES, instruction).flatMap(({ address }) => (address.and(3).isNull() ? [address] : []));
  try {
    const vaStart = find(ADD_TO_FRAME_POINTER).find((address) => ((address.readU32() >>> 10) & 0xfff) >= 16);
    // The second frame is the one of another function behind the method.
    const [, nextFrame] = vaStart ? find(SET_FRAME_POINTER) : [];
    return vaStart !== undefined && (nextFrame === undefined || vaStart.compare(nextFrame) < 0);
  } catch {
    return false;
  }
}

// 64 words of the stack, after the up to 6 registers that the other arguments leave free. Also the first function of a thread
// can read them, as each stack ends with the pthread_t of its thread.
const VARIABLE_ARG_TYPES = new Array<NativeCallbackArgumentType>(6 + 64).fill("int64");

let replaceMethod: NativeFunction<NativePointer, [NativePointer, NativePointer, NativePointer, NativePointer]> | undefined;

// method_setImplementation() doesn't know the class of the method, so it flushes the method caches of all classes, which
// takes ~2 ms on an iPhone. class_replaceMethod() only flushes those of the class and its subclasses.
function setImplementation(method: NativePointer, implementation: NativePointer, classHandle?: NativePointer): void {
  const { method_getName, method_getTypeEncoding, method_setImplementation } = ObjC.api;
  if (!classHandle) {
    method_setImplementation(method, implementation);
    return;
  }
  replaceMethod ??= new NativeFunction(Module.getGlobalExportByName("class_replaceMethod"), "pointer", ["pointer", "pointer", "pointer", "pointer"]);
  replaceMethod(classHandle, method_getName(method), implementation, method_getTypeEncoding(method));
}

// Swizzles via setImplementation(), deferring callback release until no call is in flight and none finished for idleMs.
export class ObjcSwizzler<C = unknown> {
  private readonly methods = new Map<string, SwizzledMethod<C>>();
  private readonly retired: RetiredCalls<SwizzledMethod<C>>;
  private restored = false;

  constructor(
    idleMs?: number,
    private readonly detectUnsafe: (ctx?: CpuContext) => UnsafeContext | undefined = detectUnsafeContext,
  ) {
    this.retired = new RetiredCalls(idleMs);
  }

  get retiredCount(): number {
    return this.retired.size;
  }

  hooksAt(methodHandle: NativePointer): readonly SwizzledObjcHook<C>[] {
    return this.methods.get(methodHandle.toString())?.hooks ?? [];
  }

  callbackAt(methodHandle: NativePointer): NativePointer | undefined {
    return this.methods.get(methodHandle.toString())?.callback;
  }

  add(methodHandle: NativePointer, origImp: NativePointer, callTypes: SwizzleCallTypes, hook: SwizzledObjcHook<C>): void {
    const key = methodHandle.toString();
    const existing = this.methods.get(key);
    if (existing) {
      existing.hooks = [...existing.hooks, hook];
      existing.maxFrames = mostStackFrames(existing.hooks);
      return;
    }
    if (this.restored) throw new Error("frooky is detaching");

    const slotTypes = callTypes.argTypes as NativeCallbackArgumentType[];
    const variableArgTypes = slotTypes.length > 0 && takesVariableArgs(origImp) ? VARIABLE_ARG_TYPES : [];
    const argFridaTypes: NativeCallbackArgumentType[] = ["pointer", "pointer", ...slotTypes, ...variableArgTypes];
    const retFridaType = callTypes.returnType;
    const { structLayouts } = callTypes;
    const NativeFnCtor = NativeFunction as unknown as new (
      addr: NativePointer,
      ret: NativeFunctionReturnType,
      args: NativeCallbackArgumentType[],
      options: NativeFunctionOptions,
    ) => (...args: unknown[]) => NativePointer | number | undefined;
    // With "steal", Frida would handle a later crash of the thread in the frame that an exception has left.
    const origFn = new NativeFnCtor(origImp, retFridaType, argFridaTypes, { exceptions: "propagate" });

    const entry: SwizzledMethod<C> = {
      methodHandle,
      classHandle: hook.hook.classHandle,
      origImp,
      callback: undefined as unknown as NativeCallback<NativeCallbackReturnType, NativeCallbackArgumentType[]>,
      hooks: [hook],
      maxFrames: mostStackFrames([hook]),
      inFlight: 0,
      finished: 0,
    };

    const NativeCbCtor = NativeCallback as unknown as new (
      fn: (...args: unknown[]) => unknown,
      ret: NativeFunctionReturnType,
      args: NativeCallbackArgumentType[],
    ) => NativeCallback<NativeCallbackReturnType, NativeCallbackArgumentType[]>;

    const unwindHandler: UnwindHandler<RunningMethod<C>> = {
      thrown({ calls }) {
        for (const [h, call] of calls) h.unwindHandler.thrown?.(call);
      },
      // The exception left the callback too, so neither its `finally` ran nor Frida's end of it, which unpins the script. A
      // pinned script can't be unloaded.
      ended({ calls }, exception) {
        Script.unpin();
        entry.inFlight--;
        entry.finished++;
        for (const [h, call] of calls) h.unwindHandler.ended(call, exception);
      },
    };

    const detectUnsafe = this.detectUnsafe;
    entry.callback = new NativeCbCtor(
      function (this: CallbackContext, selfArg: unknown, cmdArg: unknown, ...rawArgs: unknown[]) {
        entry.inFlight++;
        try {
          return swizzled(this.context, this.returnAddress, selfArg as NativePointer, cmdArg as NativePointer, rawArgs);
        } finally {
          entry.inFlight--;
          entry.finished++;
        }
      },
      retFridaType,
      argFridaTypes,
    );

    // objc_msgSend() jumps to the callback, so the callback's return address is in the code that sent the message.
    function swizzled(ctx: CpuContext, returnAddress: NativePointer, self: NativePointer, _cmd: NativePointer, rawArgs: unknown[]): unknown {
      const activeHooks = entry.hooks;
      const tid = enterHookCode();
      if (tid === undefined) {
        for (const activeHook of activeHooks) activeHook.skipSwizzled?.(self);
        return origFn(self, _cmd, ...rawArgs);
      }

      // Before the hooks look for a running call of the same hook, which would drop this one.
      unwoundCalls.endBelow(ctx.sp);
      const calls: RunningMethod<C>["calls"] = [];
      const grouped = activeHooks.length > 1 && openCallGroup(tid);
      try {
        let methodArgs: NativePointer[] | undefined;
        let frames: string[] | undefined;
        let skipped: UnsafeContext | undefined;

        for (let i = 0; i < activeHooks.length; i++) {
          const h = activeHooks[i];
          if (h.callerFilter && !h.callerFilter.matches(returnAddress)) {
            countFilteredCall(h.hook);
            continue;
          }
          if (methodArgs === undefined) {
            methodArgs = new Array(slotTypes.length);
            for (let j = 0; j < slotTypes.length; j++) {
              methodArgs[j] = rawToPointer(rawArgs[j] as NativePointer | number, slotTypes[j], structLayouts?.args[j]);
            }
          }
          let buildStackTrace = noStackTrace;
          if (h.needsStackTrace && h.maxStackFrames > 0) {
            buildStackTrace = () => {
              if (frames === undefined) {
                const unsafeContext = detectUnsafe(ctx);
                if (unsafeContext === "signal-stack" || unsafeContext === "low-stack") skipped = unsafeContext;
                frames = skipped === undefined ? swizzledStackFrames(ctx, entry.maxFrames) : [];
              }
              return { java: [], native: frames.slice(0, h.maxStackFrames), ...(skipped && { skipped }) };
            };
          }
          const call = h.enterSwizzled(self, methodArgs, buildStackTrace, tid, ctx.sp);
          if (call !== undefined) calls.push([h, call]);
        }
        // After all hooks have read the arguments, so that each one records what the caller passed.
        for (let i = 0; i < calls.length; i++) {
          const [h, call] = calls[i];
          try {
            h.changeSwizzledArgs?.(rawArgs as (NativePointer | number)[], call);
          } catch (e) {
            logger.warn(`${describeObjcHook(h.hook)}: 'set' failed, the call runs unchanged: ${e}`);
          }
        }
      } finally {
        if (grouped) closeCallGroup(tid);
        leaveHookCode(tid);
      }

      const running: RunningMethod<C> = { sp: ctx.sp, callback: ctx, calls };
      unwoundCalls.enter(running, unwindHandler);
      const retVal = origFn(self, _cmd, ...rawArgs);
      if (!unwoundCalls.leave(running)) return retVal;

      let changedReturn: NativePointer | number | undefined;
      if (calls.length > 0) {
        const leaveTid = enterHookCode();
        if (leaveTid !== undefined) {
          const leaveGrouped = calls.length > 1 && openCallGroup(leaveTid);
          try {
            const retPtr = rawToPointer(retVal as NativePointer | number, retFridaType, structLayouts?.returns);
            for (let i = 0; i < calls.length; i++) {
              const [h, call] = calls[i];
              h.releaseSwizzled?.(call);
              if (!entry.hooks.includes(h)) continue;
              h.leaveSwizzled(retPtr, call);
              try {
                // The caller gets the value of the last hook that sets it.
                changedReturn = h.changeSwizzledReturn?.(retVal as NativePointer | number, call) ?? changedReturn;
              } catch (e) {
                logger.warn(`${describeObjcHook(h.hook)}: 'set' of the return value failed, the caller gets the original: ${e}`);
              }
            }
          } finally {
            if (leaveGrouped) closeCallGroup(leaveTid);
            leaveHookCode(leaveTid);
          }
        }
      }
      return changedReturn ?? retVal;
    }

    setImplementation(methodHandle, entry.callback, hook.hook.classHandle);
    originalImplementations.set(entry.callback.strip().toString(), origImp);
    this.methods.set(key, entry);
  }

  remove(methodHandle: NativePointer, hook: SwizzledObjcHook<C>): void {
    const key = methodHandle.toString();
    const entry = this.methods.get(key);
    if (!entry) return;
    entry.hooks = entry.hooks.filter((other) => other !== hook);
    if (entry.hooks.length > 0) {
      entry.maxFrames = mostStackFrames(entry.hooks);
      return;
    }
    this.methods.delete(key);
    this.restore(entry);
  }

  async restoreAll(timeoutMs: number): Promise<boolean> {
    this.restored = true;
    for (const entry of this.methods.values()) this.restore(entry);
    this.methods.clear();
    return this.retired.whenReleased(timeoutMs);
  }

  private restore(entry: SwizzledMethod<C>): void {
    setImplementation(entry.methodHandle, entry.origImp, entry.classHandle);
    originalImplementations.delete(entry.callback.strip().toString());
    this.retired.add(entry, entry);
  }
}
