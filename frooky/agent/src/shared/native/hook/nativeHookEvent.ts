import type { DecodedException, DecodedArgs, DecodedReturnValue } from "../../decoders/framework/decodedValue";
import { HookEvent } from "../../event/hookEvent";
import type { NativeCallTarget, NativeHookTarget } from "../../output/frookyOutput";
import { describeNativeTarget } from "../../input/inputNativeHookCollection";
import type { HookStackTrace } from "../../platformStackTrace";
import type { NativeHook } from "./nativeHook";

export class NativeHookEvent extends HookEvent {
  declare protected readonly hook: NativeHook;

  constructor(
    hook: NativeHook,
    decodedArgs?: DecodedArgs,
    returnValue?: DecodedReturnValue,
    stackTrace?: HookStackTrace,
    exception?: DecodedException,
  ) {
    super(decodedArgs, returnValue, stackTrace, exception);
    this.hook = hook;
  }

  get kind() {
    return "native" as const;
  }

  get module(): string {
    return this.hook.module.name;
  }

  get symbol(): string | undefined {
    return this.hook.symbolName;
  }

  get offset(): string | undefined {
    return this.hook.offset;
  }

  get address(): string {
    return this.hook.address.toString();
  }

  protected override targetFields(): NativeCallTarget {
    return { module: this.module, symbol: this.symbol, offset: this.offset, address: this.address };
  }

  static targetOf(hook: NativeHook): NativeHookTarget {
    return new NativeHookEvent(hook).targetFields();
  }

  override describeTarget(): string {
    return describeNativeTarget(this.module, this);
  }
}
