import type { DecodedException, DecodedArgs, DecodedValue } from "../../../shared/decoders/framework/decodedValue";
import { HookEvent } from "../../../shared/event/hookEvent";
import type { ObjcCallTarget, ObjcHookTarget } from "../../../shared/output/frookyOutput";
import type { HookStackTrace } from "../../../shared/platformStackTrace";
import type { ObjcHook } from "./objcHook";
import { describeObjcHook, implementingClassOf, objcMethodName } from "./objcHook";

export class ObjcHookEvent extends HookEvent {
  declare protected readonly hook: ObjcHook;

  constructor(
    hook: ObjcHook,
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
    return "objc" as const;
  }

  get objcClass(): string {
    return this.matchedClass ?? this.hook.objcClass;
  }

  protected override targetVariant(): string | undefined {
    return this.matchedClass;
  }

  get method(): string {
    return objcMethodName(this.hook);
  }

  protected override targetFields(): ObjcCallTarget {
    return { objcClass: this.objcClass, method: this.method };
  }

  // With the class that has the code, which tells the hooks of a protocol apart.
  static targetOf(hook: ObjcHook): ObjcHookTarget {
    return { objcClass: hook.objcClass, implementingClass: implementingClassOf(hook), method: objcMethodName(hook) };
  }

  override describeTarget(): string {
    return describeObjcHook(this.hook);
  }
}
