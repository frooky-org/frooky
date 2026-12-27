import type { HookKindDefinition } from "../shared/hook/hookKind";
import { nativeHookKind } from "../shared/native/nativeHookKind";
import { watchExceptions } from "./iosExceptions";
import { IosStackTrace } from "./iosStackTrace";
import { IOS_NATIVE_REGISTRY } from "./native/decoders/framework/iosNativeRegistry";
import { objcHookKind } from "./objc/objcHookKind";
import { swiftHookKind } from "./swift/swiftHookKind";

export function iosHookKinds(): HookKindDefinition[] {
  return [objcHookKind(), swiftHookKind(), nativeHookKind(IosStackTrace, "ios", IOS_NATIVE_REGISTRY, watchExceptions)];
}
