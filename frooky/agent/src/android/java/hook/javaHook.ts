import type Java from "frida-java-bridge";
import type { Param, RetType } from "../../../shared/decoders/framework/decodable";
import type { Hook, MethodType } from "../../../shared/hook/hook";
import type { SameHookCalls } from "../../../shared/hook/sameHookCalls";
import type { JavaDecodable } from "../decoders/framework/javaDecoderResolver";

export interface JavaHook extends Hook {
  method: Java.Method;
  methodName: string;
  methodType: MethodType;
  params?: (Param & JavaDecodable)[];
  returns?: RetType & JavaDecodable;
  // The classes and interfaces of the hook file whose objects run `method`, although it belongs to another class. Only the calls on
  // these objects are recorded.
  inheritedBy?: readonly Java.Wrapper[];
  // The pattern of the hook file that `inheritedBy` matches.
  classPattern?: string;
  sameHookCalls?: SameHookCalls<JavaHook, NativePointer>;
}

export function hookedClassName({ inheritedBy, classPattern, method }: JavaHook): string {
  return classPattern ?? String((inheritedBy?.[0] ?? method.holder).$className);
}
