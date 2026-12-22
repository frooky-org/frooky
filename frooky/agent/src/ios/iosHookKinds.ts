import { nativeHookKind } from "../native/nativeHookKind";
import type { HookKindDefinition } from "../shared/hook/hookKind";
import { KNOWN_FUNCTIONS } from "./iosKnownFunctions.generated";
import { KNOWN_STRUCTS } from "./iosKnownStructs.generated";
import { IosNativeDecoderResolver, isIosPointerType } from "./iosNativeDecoderResolver";
import { IosStackTrace } from "./iosStackTrace";
import { objcHookKind } from "./objc/objcHookKind";
import { enumCType } from "./objc/objcTypes";
import { swiftHookKind } from "./swift/swiftHookKind";

export function iosHookKinds(): HookKindDefinition[] {
  return [
    objcHookKind(),
    swiftHookKind(),
    nativeHookKind(IosStackTrace, "ios", {
      knownFunctions: KNOWN_FUNCTIONS,
      knownStructs: KNOWN_STRUCTS[Process.arch],
      decoderResolver: IosNativeDecoderResolver,
      isPlatformType: isIosPointerType,
      platformCType: enumCType,
    }),
  ];
}
