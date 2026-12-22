import { describeKnownStructs } from "../native/knownStructsTestSupport";
import { KNOWN_STRUCTS } from "./androidKnownStructs.generated";
import { AndroidNativeDecoderResolver } from "./androidNativeDecoderResolver";

describeKnownStructs("KNOWN_STRUCTS of Android", AndroidNativeDecoderResolver, { knownStructs: KNOWN_STRUCTS[Process.arch] });
