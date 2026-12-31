import type { DecodedException, DecodedArgs, DecodedValue } from "../../../shared/decoders/framework/decodedValue";
import { HookEvent } from "../../../shared/event/hookEvent";
import type { JavaCallTarget, JavaHookTarget } from "../../../shared/output/frookyOutput";
import type { MethodType } from "../../../shared/hook/hook";
import type { HookStackTrace } from "../../../shared/platformStackTrace";
import type { JavaHook } from "./javaHook";
import { hookedClassName } from "./javaHook";
import { toJavaOutput } from "./javaOutputTypes";
import { toJavaTypeName } from "../../../shared/input/inputJavaNames";
import { logTypeName } from "../../../shared/logTypeName";

export class JavaHookEvent extends HookEvent {
  declare protected readonly hook: JavaHook;

  constructor(
    hook: JavaHook,
    objectId: string | undefined,
    decodedArgs?: DecodedArgs,
    returnValue?: DecodedValue,
    stackTrace?: HookStackTrace,
    exception?: DecodedException,
    // Of the classes that the pattern of the hook file matches, the one of the object.
    private readonly matchedClass?: string,
    objectClass?: string,
  ) {
    super(decodedArgs, returnValue, stackTrace, exception, objectId);
    this.hook = hook;
    this.objectClass = objectClass;
  }

  get kind() {
    return "java" as const;
  }

  get javaClass(): string {
    return this.matchedClass ?? hookedClassName(this.hook);
  }

  protected override targetVariant(): string | undefined {
    return this.matchedClass;
  }

  get declaringClass(): string | undefined {
    return this.hook.inheritedBy && String(this.hook.method.holder.$className);
  }

  get method(): string {
    return this.hook.methodName;
  }

  get methodType(): MethodType {
    return this.hook.methodType;
  }

  protected override outputObjectClass(fridaTypes: boolean): string | undefined {
    return fridaTypes || this.objectClass === undefined ? this.objectClass : toJavaTypeName(this.objectClass);
  }

  protected override outputValues(fridaTypes: boolean): Pick<HookEvent, "argsIn" | "argsOut" | "returnValue"> {
    if (fridaTypes) return this;
    return {
      argsIn: this.argsIn?.map(toJavaOutput),
      argsOut: this.argsOut?.map(toJavaOutput),
      returnValue: this.returnValue && toJavaOutput(this.returnValue),
    };
  }

  protected override targetFields(fridaTypes: boolean): JavaCallTarget {
    const { javaClass, declaringClass, method, methodType } = this;
    if (fridaTypes) return { javaClass, declaringClass, method, methodType };
    return { javaClass: toJavaTypeName(javaClass), declaringClass: declaringClass && toJavaTypeName(declaringClass), method, methodType };
  }

  // With the types of the parameters, which tell the overloads of a method apart.
  static targetOf(hook: JavaHook, fridaTypes: boolean): JavaHookTarget {
    const params = hook.method.argumentTypes.map((type) => String(type.className ?? type.name));
    return { ...new JavaHookEvent(hook, undefined).targetFields(fridaTypes), params: fridaTypes ? params : params.map(toJavaTypeName) };
  }

  override describeTarget(): string {
    return `${logTypeName(this.javaClass)}.${this.method}`;
  }
}
