import { nativeHookKind } from "../native/nativeHookKind";
import type { HookKindDefinition } from "../shared/hook/hookKind";
import { KNOWN_FUNCTIONS } from "./androidKnownFunctions.generated";
import { KNOWN_STRUCTS } from "./androidKnownStructs.generated";
import { AndroidNativeDecoderResolver } from "./androidNativeDecoderResolver";
import { AndroidStackTrace } from "./androidStackTrace";
import { javaHookKind } from "./java/javaHookKind";
import { javaReference } from "./java/javaReference";

export function androidHookKinds(): HookKindDefinition[] {
  return [
    javaHookKind(),
    nativeHookKind(AndroidStackTrace, "android", {
      knownLibraries: KNOWN_FUNCTIONS,
      knownStructs: KNOWN_STRUCTS[Process.arch],
      decoderResolver: AndroidNativeDecoderResolver,
      buildJavaReference: javaReference,
    }),
  ];
}
