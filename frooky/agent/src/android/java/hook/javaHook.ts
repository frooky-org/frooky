import type Java from "frida-java-bridge";
import type { Param, RetType } from "../../../shared/decoders/framework/decodable";
import type { Hook, MethodType } from "../../../shared/hook/hook";
import { logTypeName } from "../../../shared/logTypeName";
import type { SameHookCalls } from "../../../shared/hook/sameHookCalls";
import type { JavaDecodable } from "../decoders/framework/javaDecoderResolver";

export interface JavaHook extends Hook {
  method: Java.Method;
  methodName: string;
  methodType: MethodType;
  params?: (Param & JavaDecodable)[];
  returns?: RetType & JavaDecodable;
  // The class or interface of the hook file that the hook is for, or the pattern if only the object of a call says which class it is.
  hookedClass: string;
  // The classes and interfaces of the hook file whose objects run `method`, although it belongs to another class. Only the calls on
  // these objects are recorded.
  inheritedBy?: readonly Java.Wrapper[];
  // Whether `hookedClass` is a pattern, which `inheritedBy` matches.
  isClassPattern?: boolean;
  sameHookCalls?: SameHookCalls<JavaHook, NativePointer>;
}

// The class that has the code, if it isn't the one of the hook file.
export function implementingClassOf({ method, hookedClass }: JavaHook): string | undefined {
  const implementingClass = String(method.holder.$className);
  return implementingClass === hookedClass ? undefined : implementingClass;
}

// The hooks of an interface only differ in the class with the code.
export function describeJavaHook(hook: JavaHook, params = ""): string {
  const implementingClass = implementingClassOf(hook);
  return `${logTypeName(hook.hookedClass)}.${hook.methodName}${params}${implementingClass === undefined ? "" : ` (in ${logTypeName(implementingClass)})`}`;
}
