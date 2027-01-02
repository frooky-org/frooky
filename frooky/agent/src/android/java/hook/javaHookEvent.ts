import type { DecodedException, DecodedArgs, DecodedValue } from "../../../shared/decoders/framework/decodedValue";
import { HookEvent } from "../../../shared/event/hookEvent";
import type { JavaCallTarget, JavaHookTarget } from "../../../shared/output/frookyOutput";
import type { MethodType } from "../../../shared/hook/hook";
import type { HookStackTrace } from "../../../shared/platformStackTrace";
import type { JavaHook } from "./javaHook";
import { describeJavaHook, implementingClassOf } from "./javaHook";
import { toJavaEventValue } from "./javaOutputTypes";
import { toJavaTypeName } from "../../../shared/input/inputJavaNames";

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
    return this.matchedClass ?? this.hook.hookedClass;
  }

  protected override targetVariant(): string | undefined {
    return this.matchedClass;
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

  protected override outputValue<T extends DecodedValue>(decoded: T, fridaTypes: boolean): T {
    return fridaTypes ? super.outputValue(decoded, fridaTypes) : toJavaEventValue(decoded);
  }

  protected override targetFields(fridaTypes: boolean): JavaCallTarget {
    const { javaClass, method, methodType } = this;
    return { javaClass: fridaTypes ? javaClass : toJavaTypeName(javaClass), method, methodType };
  }

  // With the class that has the code, which tells the hooks of an interface apart, and the types of the parameters, which tell the overloads
  // of a method apart.
  static targetOf(hook: JavaHook, fridaTypes: boolean): JavaHookTarget {
    const shown = (type: string) => (fridaTypes ? type : toJavaTypeName(type));
    const { javaClass, ...method } = new JavaHookEvent(hook, undefined).targetFields(fridaTypes);
    const implementingClass = implementingClassOf(hook);
    const params = hook.method.argumentTypes.map((type) => shown(String(type.className ?? type.name)));
    return { javaClass, implementingClass: implementingClass && shown(implementingClass), ...method, params };
  }

  override describeTarget(): string {
    return describeJavaHook(this.hook);
  }
}
