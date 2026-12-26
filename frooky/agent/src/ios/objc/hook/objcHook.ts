import type { Param, RetType } from "../../../shared/decoders/decodable";
import type { ObjcMethodType } from "../../../shared/output/frookyOutput";
import type { Hook } from "../../../shared/hook/hook";
import type { SameHookCalls } from "../../../shared/hook/sameHookCalls";
import type { ObjcDecodable } from "../decoders/objcDecoderResolver";
import type { ObjcMethodSignature } from "../objcBridgeWorkarounds";

export type { ObjcMethodType };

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

export function describeObjcHook(hook: ObjcHook): string {
  return `${hook.methodType === "class" ? "+" : "-"}[${hook.objcClass} ${hook.selector}]`;
}
