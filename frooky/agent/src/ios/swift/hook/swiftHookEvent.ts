import type { DecodedException, DecodedArgs, DecodedValue } from "../../../shared/decoders/framework/decodedValue";
import { HookEvent } from "../../../shared/event/hookEvent";
import type { SwiftCallTarget, SwiftHookTarget } from "../../../shared/output/frookyOutput";
import type { MethodType } from "../../../shared/hook/hook";
import type { SwiftTypeKind } from "../../../shared/hook/hookDeclaration";
import { describeSwiftTarget } from "../../../shared/input/inputSwiftHookCollection";
import type { HookStackTrace } from "../../../shared/platformStackTrace";
import type { SwiftHook } from "./swiftHook";
import { formatSwiftMethodSelector } from "./swiftHook";

export class SwiftHookEvent extends HookEvent {
  declare protected readonly hook: SwiftHook;
  declare readonly swiftType: string;

  constructor(
    hook: SwiftHook,
    swiftType: string,
    objectId: string | undefined,
    decodedArgs?: DecodedArgs,
    returnValue?: DecodedValue,
    stackTrace?: HookStackTrace,
    exception?: DecodedException,
    objectClass?: string,
  ) {
    super(decodedArgs, returnValue, stackTrace, exception, objectId);
    this.hook = hook;
    this.swiftType = swiftType;
    this.objectClass = objectClass;
  }

  get kind() {
    return "swift" as const;
  }

  get swiftKind(): SwiftTypeKind {
    return this.hook.swiftKind;
  }

  get declaringClass(): string | undefined {
    return this.hook.receivers && this.hook.codeType;
  }

  get method(): string {
    return formatSwiftMethodSelector(this.hook.methodName, this.hook.argLabels);
  }

  get methodType(): MethodType {
    return this.hook.methodType;
  }

  get symbol(): string | undefined {
    return this.hook.witnessReceiver ? undefined : this.hook.mangledSymbol;
  }

  protected override targetVariant(): string {
    return this.swiftType;
  }

  protected override targetFields(): SwiftCallTarget {
    return {
      swiftType: this.swiftType,
      declaringClass: this.declaringClass,
      swiftKind: this.swiftKind,
      method: this.method,
      methodType: this.methodType,
      ...(this.symbol && { symbol: this.symbol }),
    };
  }

  // With the types of the parameters, which tell the overloads of a method apart.
  static targetOf(hook: SwiftHook): SwiftHookTarget {
    return { ...new SwiftHookEvent(hook, hook.swiftType, undefined).targetFields(), params: hook.signature.argTypeNames };
  }

  override describeTarget(): string {
    return describeSwiftTarget(this.swiftType, this.method);
  }
}
