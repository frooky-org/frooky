import ObjC from "frida-objc-bridge";
import Swift, { SwiftError } from "frida-swift-bridge";
import type { Param } from "../../../shared/decoders/decodable";
import type { Hook, MethodType } from "../../../shared/hook/hook";
import type { SwiftTypeKind } from "../../../shared/hook/hookDeclaration";
import type { SameHookCalls } from "../../../shared/hook/sameHookCalls";
import {
  attachAsyncWithOneContext,
  attachAsyncWithoutNewCode,
  attachToDispatchThunk,
  attachToPlainFunction,
  attachWithImportedCFallback,
  attachWithoutDroppedCalls,
  isUnresolvedImportedCType,
} from "../swiftBridgeWorkarounds";
import type { SwiftMethodSignature } from "../swiftMethodDeclaration";
import { seedFrozenSdkTypes } from "../swiftRuntimeTypes";

export interface SwiftHook extends Hook {
  swiftType: string;
  // The superclass that implements the method, if `swiftType` only inherits it, and `swiftType` as Objective-C names it.
  inheritedFrom?: { declaringClass: string; receiverClass: string };
  swiftKind: SwiftTypeKind;
  methodName: string;
  methodType: MethodType;
  methodSymbol: string;
  // Without the Mach-O '_' prefix.
  mangledSymbol?: string;
  address: NativePointer;
  allocatingAddress?: NativePointer;
  argLabels: string[];
  signature: SwiftMethodSignature;
  params: Param[];
  throws?: boolean;
  isAsync?: boolean;
  sameHookCalls?: SameHookCalls<SwiftHook, NativePointer>;
}

export function formatSwiftMethodSelector(methodName: string, argLabels: readonly string[]): string {
  const labels = argLabels.map((label) => `${label || "_"}:`).join("");
  return `${methodName}(${labels})`;
}

export function describeSwiftHook(hook: SwiftHook): string {
  return `${hook.swiftType}.${formatSwiftMethodSelector(hook.methodName, hook.argLabels)}`;
}

export type SwiftAttachCallbacks = {
  onEnter?: (this: InvocationContext, args: unknown[]) => void;
  onLeave?: (this: InvocationContext, retval: unknown, error?: unknown) => void;
};

// The bridge gives an Objective-C error as a bare pointer; on Darwin every untyped Swift error bridges to `NSError`.
// It is in x21 when a function returns, and in x20 when an async one completes.
function describeThrownError(context: InvocationContext, error: unknown, register: "x20" | "x21"): unknown {
  const thrown = (context.context as unknown as Record<string, NativePointer | undefined>)[register];
  if (thrown && !thrown.isNull()) {
    try {
      return ObjC.available ? String(new ObjC.Object(thrown)) : thrown.toString();
    } catch {
      return thrown.toString();
    }
  }
  return error instanceof SwiftError ? String(error.value ?? error.message) : error;
}

// `dropsCall` is asked before the arguments of a call are decoded; the callbacks don't get the calls it drops.
export function attachSwiftHook(
  address: NativePointer,
  signature: SwiftMethodSignature,
  callbacks: SwiftAttachCallbacks,
  { isGeneric, dropsCall }: { isGeneric: boolean; dropsCall: (context: InvocationContext) => boolean },
): InvocationListener {
  seedFrozenSdkTypes();
  return attachWithoutDroppedCalls(dropsCall, () => attachToFunction(address, signature, callbacks, isGeneric));
}

function attachToFunction(
  address: NativePointer,
  signature: SwiftMethodSignature,
  callbacks: SwiftAttachCallbacks,
  isGeneric: boolean,
): InvocationListener {
  if (signature.isAsync) {
    const asyncCallbacks: SwiftAttachCallbacks = {
      onEnter: callbacks.onEnter,
      onLeave: callbacks.onLeave
        ? function (retval, error) {
            const isUntypedError = error !== undefined && !signature.throwsTypedError;
            callbacks.onLeave!.call(this, retval, isUntypedError ? describeThrownError(this, error, "x20") : error);
          }
        : undefined,
    };
    if (Process.codeSigningPolicy === "optional") return attachAsyncWithOneContext(address, asyncCallbacks);
    return attachAsyncWithoutNewCode((arm) => attachAsyncWithOneContext(address, asyncCallbacks, arm));
  }

  const syncCallbacks: SwiftAttachCallbacks = {
    onEnter: callbacks.onEnter,
    onLeave: callbacks.onLeave
      ? function (retval, error) {
          if (error !== undefined) {
            callbacks.onLeave!.call(this, null, describeThrownError(this, error, "x21"));
            return;
          }
          callbacks.onLeave!.call(this, retval);
        }
      : undefined,
  };
  // Only the bridge reads the type arguments of a generic function.
  const plainListener = isGeneric ? undefined : attachToPlainFunction(address, signature, syncCallbacks);
  if (plainListener) return plainListener;
  try {
    return attachToDispatchThunk(address, () => Swift.Interceptor.attach(address, syncCallbacks));
  } catch (e) {
    if (isUnresolvedImportedCType(e)) return attachWithImportedCFallback(address, signature, syncCallbacks);
    throw e;
  }
}
