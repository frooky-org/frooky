import type { HookKindDefinition } from "../shared/hook/hookKind";
import { nativeHookKind } from "../shared/native/nativeHookKind";
import { IosStackTrace } from "./iosStackTrace";
import { IOS_NATIVE_REGISTRY } from "./native/decoders/iosNativeRegistry";
import { objcHookKind } from "./objc/objcHookKind";
import { swiftFieldsOf } from "./swift/decoders/swiftFields";
import { swiftHookKind } from "./swift/swiftHookKind";

export function iosHookKinds(): HookKindDefinition[] {
  return [objcHookKind(swiftFieldsOf), swiftHookKind(), nativeHookKind(IosStackTrace, "ios", IOS_NATIVE_REGISTRY)];
}
