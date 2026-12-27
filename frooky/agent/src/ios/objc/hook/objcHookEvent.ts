import type { DecodedException, DecodedArgs, DecodedValue } from "../../../shared/decoders/decodedValue";
import { HookEvent } from "../../../shared/event/hookEvent";
import type { ObjcCallTarget, ObjcHookTarget } from "../../../shared/output/frookyOutput";
import type { HookStackTrace } from "../../../shared/platformStackTrace";
import type { ObjcHook, ObjcMethodType } from "./objcHook";

export class ObjcHookEvent extends HookEvent {
  declare protected readonly hook: ObjcHook;

  constructor(
    hook: ObjcHook,
    objectId: string | undefined,
    decodedArgs?: DecodedArgs,
    returnValue?: DecodedValue,
    stackTrace?: HookStackTrace,
    exception?: DecodedException,
  ) {
    super(decodedArgs, returnValue, stackTrace, exception, objectId);
    this.hook = hook;
  }

  get kind() {
    return "objc" as const;
  }

  get objcClass(): string {
    return this.hook.objcClass;
  }

  get declaringClass(): string | undefined {
    return this.hook.declaringClass;
  }

  get method(): string {
    return this.hook.selector;
  }

  get methodType(): ObjcMethodType {
    return this.hook.methodType;
  }

  protected override targetFields(): ObjcCallTarget {
    return { objcClass: this.objcClass, declaringClass: this.declaringClass, method: this.method, methodType: this.methodType };
  }

  static targetOf(hook: ObjcHook): ObjcHookTarget {
    return new ObjcHookEvent(hook, undefined).targetFields();
  }

  override describeTarget(): string {
    return `${this.methodType === "class" ? "+" : "-"}[${this.objcClass} ${this.method}]`;
  }
}
