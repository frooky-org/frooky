import type { HookKindDefinition } from "../shared/hook/hookKind";
import { letExceptionsPassHooks } from "../shared/gum/interceptorWorkarounds";
import { nativeHookKind } from "../shared/native/nativeHookKind";
import { AndroidStackTrace } from "./androidStackTrace";
import { javaHookKind } from "./java/javaHookKind";
import { ANDROID_NATIVE_REGISTRY } from "./native/decoders/framework/androidNativeRegistry";

export function androidHookKinds(): HookKindDefinition[] {
  return [javaHookKind(), nativeHookKind(AndroidStackTrace, "android", ANDROID_NATIVE_REGISTRY, letExceptionsPassHooks)];
}
