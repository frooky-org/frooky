import { describeKnownStructs } from "../native/knownStructsTestSupport";
import { KNOWN_STRUCTS } from "./iosKnownStructs.generated";
import { IosNativeDecoderResolver, isIosPointerType } from "./iosNativeDecoderResolver";
import { enumCType } from "./objc/objcTypes";

describeKnownStructs("KNOWN_STRUCTS of iOS", IosNativeDecoderResolver, {
  knownStructs: KNOWN_STRUCTS[Process.arch],
  isPlatformType: isIosPointerType,
  platformCType: enumCType,
});
