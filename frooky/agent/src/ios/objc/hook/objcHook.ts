import type { Param, RetType } from "../../../shared/decoders/framework/decodable";
import type { Hook } from "../../../shared/hook/hook";
import type { SameHookCalls } from "../../../shared/hook/sameHookCalls";
import type { ObjcDecodable } from "../decoders/framework/objcDecoderResolver";
import type { ObjcMethodSignature } from "../objcBridgeWorkarounds";

export type ObjcMethodType = "instance" | "class";

export interface ObjcHook extends Hook {
  objcClass: string;
  // The superclass that implements the method, if `objcClass` only inherits it.
  declaringClass?: string;
  selector: string;
  methodType: ObjcMethodType;
  address: NativePointer;
  methodHandle?: NativePointer;
  // The class that has the method itself, its metaclass for a class method.
  classHandle?: NativePointer;
  params: (Param & ObjcDecodable)[];
  returns?: RetType & ObjcDecodable;
  // From the method's type encoding; determines register classes and swizzle signature regardless of declared params.
  encodedArgTypes: string[];
  encodedReturnType: string;
  structCallTypes?: ObjcMethodSignature["structCallTypes"];
  structLayouts?: ObjcMethodSignature["structLayouts"];
  sameHookCalls?: SameHookCalls<ObjcHook, NativePointer>;
}

const signOf = ({ methodType }: ObjcHook): "+" | "-" => (methodType === "class" ? "+" : "-");

// As in a hook file, e.g. `-setObject:forKey:`.
export function objcMethodName(hook: ObjcHook): string {
  return `${signOf(hook)}${hook.selector}`;
}

export function describeObjcHook(hook: ObjcHook): string {
  return `${signOf(hook)}[${hook.objcClass} ${hook.selector}]`;
}
