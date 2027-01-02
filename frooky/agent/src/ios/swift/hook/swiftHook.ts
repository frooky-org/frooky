import type { DecodedException } from "../../../shared/decoders/framework/decodedValue";
import ObjC from "frida-objc-bridge";
import Swift, { SwiftError } from "frida-swift-bridge";
import type { Param } from "../../../shared/decoders/framework/decodable";
import type { Hook, MethodType } from "../../../shared/hook/hook";
import type { SwiftTypeKind } from "../../../shared/hook/hookDeclaration";
import type { ProtocolCode } from "../swiftBridgeWorkarounds";
import {
  attachAsyncWithOneContext,
  attachAsyncWithoutNewCode,
  attachToGenericMethod,
  attachToMethod,
  attachToPlainFunction,
  attachToProtocolCode,
  attachWithImportedCFallback,
  attachWithoutDroppedCalls,
  errorValueAt,
  isUnresolvedImportedCType,
} from "../swiftBridgeWorkarounds";
import type { SwiftMethodSignature } from "../swiftMethodDeclaration";
import { withoutOrigin } from "../swiftMethodDeclaration";
import { withoutGenericArgs } from "../../objc/decoders/helpers/objcObjects";
import { nameOfType } from "../decoders/helpers/swiftMetadata";
import { seedFrozenSdkTypes } from "../swiftRuntimeTypes";
import type { SwiftReceivers, SwiftTypeReceiver } from "./swiftReceivers";
import type { SwiftSameHookCalls } from "./swiftSameHookCalls";

export interface SwiftHook extends Hook {
  // The type or the protocol of the hook file, or the pattern for a method that several types of it inherit.
  swiftType: string;
  swiftKind: SwiftTypeKind;
  // The type whose method it is: `swiftType`, one below it, or a superclass or a protocol of it.
  implementingType: string;
  implementingKind: SwiftTypeKind;
  // The type that has the code: `implementingType`, or the protocol for the calls through it.
  codeType: string;
  // Whether it runs on an object, which is in x20.
  hasObject: boolean;
  // The types of the hook file, if they only inherit the code.
  receivers?: SwiftReceivers;
  // Whether the events name the one of `receivers` that the object belongs to.
  isTypePattern?: boolean;
  protocolCode?: ProtocolCode;
  // Of a function that only the protocol has a name for, which is then also the one of `mangledSymbol`.
  witnessReceiver?: SwiftTypeReceiver;
  // Of a `static` or `class` method of a class: the class that it is called on, in x20.
  classReceiver?: SwiftTypeReceiver;
  methodName: string;
  methodType: MethodType;
  methodSymbol: string;
  // Without the Mach-O '_' prefix.
  mangledSymbol: string;
  address: NativePointer;
  allocatingAddress?: NativePointer;
  argLabels: string[];
  signature: SwiftMethodSignature;
  params: Param[];
  throws?: boolean;
  isAsync?: boolean;
  // By the address of the object or, without one, the name of the type.
  sameHookCalls?: SwiftSameHookCalls;
}

export function formatSwiftMethodSelector(methodName: string, argLabels: readonly string[]): string {
  const labels = argLabels.map((label) => `${label || "_"}:`).join("");
  return `${methodName}(${labels})`;
}

// The type that has the code, if it isn't the one of the hook file.
export const implementingClassOf = ({ swiftType, implementingType }: SwiftHook): string | undefined =>
  implementingType === swiftType ? undefined : implementingType;

// The hooks of a protocol only differ in the type with the code.
export function describeSwiftHook(hook: SwiftHook): string {
  const implementingClass = implementingClassOf(hook);
  const target = `${hook.swiftType}.${formatSwiftMethodSelector(hook.methodName, hook.argLabels)}`;
  return implementingClass === undefined ? target : `${target} (in ${implementingClass})`;
}

// The type arguments of a call don't make it another type.
export const isSameSwiftType = (type: string, other: string): boolean =>
  type === other || ((type.includes("<") || other.includes("<")) && withoutGenericArgs(type) === withoutGenericArgs(other));

export type SwiftAttachCallbacks = {
  onEnter?: (this: InvocationContext, args: unknown[]) => void;
  onLeave?: (this: InvocationContext, retval: unknown, error?: unknown) => void;
};

export type SwiftHookCallbacks = {
  onEnter?: SwiftAttachCallbacks["onEnter"];
  onLeave?: (this: InvocationContext, retval: unknown, thrown?: DecodedException) => void;
};

const UNTYPED_ERROR = "Swift.Error";
const SWIFT_ERROR_CLASS = "__SwiftNativeNSError";

// The bridge gives an Objective-C error as a bare pointer; on Darwin every untyped Swift error bridges to `NSError`.
// It is in x21 when a function returns, and in x20 when an async one completes. The error of `throws(E)` is a value of its type.
export function describeThrown(
  context: InvocationContext,
  error: unknown,
  { thrownTypeName }: Pick<SwiftMethodSignature, "thrownTypeName">,
  register: "x20" | "x21",
): DecodedException {
  if (thrownTypeName !== undefined) return { type: withoutOrigin(thrownTypeName), value: textOf(error) };
  const thrown = (context.context as unknown as Record<string, NativePointer | undefined>)[register];
  if (!thrown || thrown.isNull()) return { type: UNTYPED_ERROR, value: textOf(error instanceof SwiftError ? (error.value ?? error.message) : error) };
  try {
    return describeError(thrown);
  } catch {
    return { type: UNTYPED_ERROR, value: thrown.toString() };
  }
}

function describeError(thrown: NativePointer): DecodedException {
  const error = new ObjC.Object(thrown);
  const type =
    error.$className === SWIFT_ERROR_CLASS
      ? nameOfType(errorValueAt(Memory.alloc(Process.pointerSize).writePointer(thrown)).type)
      : String(error.domain());
  const text = String(error);
  // `Error Domain=<domain> Code=1 "..."`
  const domain = `Error Domain=${type} `;
  return { type, value: text.startsWith(domain) ? text.slice(domain.length) : text };
}

function textOf(error: unknown): string {
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

// `dropsCall` is asked before the arguments of a call are decoded; the callbacks don't get the calls it drops.
export function attachSwiftHook(
  address: NativePointer,
  mangledSymbol: string,
  signature: SwiftMethodSignature,
  callbacks: SwiftHookCallbacks,
  { isGeneric, protocolCode, dropsCall }: { isGeneric: boolean; protocolCode?: ProtocolCode; dropsCall: (context: InvocationContext) => boolean },
): InvocationListener {
  seedFrozenSdkTypes();
  const attach = (equal: SwiftMethodSignature, reading: SwiftHookCallbacks) => attachToFunction(address, equal, reading, isGeneric);
  return attachWithoutDroppedCalls(dropsCall, () => {
    if (protocolCode) return attachToProtocolCode(address, signature, protocolCode, callbacks, attach);
    if (isGeneric) return attachToGenericMethod(address, mangledSymbol, signature, callbacks, attach);
    return attachToMethod(address, mangledSymbol, () => attach(signature, callbacks));
  });
}

function attachToFunction(
  address: NativePointer,
  signature: SwiftMethodSignature,
  callbacks: SwiftHookCallbacks,
  isGeneric: boolean,
): InvocationListener {
  if (signature.isAsync) {
    const asyncCallbacks: SwiftAttachCallbacks = {
      onEnter: callbacks.onEnter,
      onLeave: callbacks.onLeave
        ? function (retval, error) {
            callbacks.onLeave!.call(this, retval, error === undefined ? undefined : describeThrown(this, error, signature, "x20"));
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
            callbacks.onLeave!.call(this, null, describeThrown(this, error, signature, "x21"));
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
    return Swift.Interceptor.attach(address, syncCallbacks);
  } catch (e) {
    if (isUnresolvedImportedCType(e)) return attachWithImportedCFallback(address, signature, syncCallbacks);
    throw e;
  }
}
