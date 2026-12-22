import type { HookKindDefinition } from "../shared/hook/hookKind";
import { defineHookKind, describeLookupName } from "../shared/hook/hookKind";
import { describeNativeTarget, isNativeHookCollection, normalizeNativeHook } from "../shared/inputParsing/inputNativeHookCollection";
import type { TargetPlatform } from "../shared/platform";
import type { PlatformStackTrace } from "../shared/platformStackTrace";
import type { NativeHookDeclaration } from "../shared/hook/hookDeclaration";
import { logger } from "../shared/logger";
import { withParsedCStructs } from "./cStructText";
import { NativeDecoderResolver } from "./decoders/nativeDecoderResolver";
import { resolveNamedTypes } from "./decoders/nativeTypeResolver";
import { finalizeNativeHook, skipBlockedFunction } from "./hook/nativeHookChecks";
import type { NativeHookManagerOptions } from "./hook/nativeHookManager";
import { NativeHookManager } from "./hook/nativeHookManager";
import { structPointer } from "./nativeStructs";
import { applyTypeDefinitions, skipHooksWithUnknownTypes } from "./nativeTypes";

export type NativeHookKindOptions = NativeHookManagerOptions;

// A struct that frooky can't lay out would fail in every call.
function skipHooksWithInvalidStructs(hooks: NativeHookDeclaration[], module: string, options: NativeHookKindOptions = {}): NativeHookDeclaration[] {
  const resolver = resolveNamedTypes(options.decoderResolver ?? NativeDecoderResolver, options);
  return hooks.filter((hook) => {
    try {
      for (const decodable of [...(hook.params ?? []), ...(hook.returns ? [hook.returns] : [])]) {
        if (structPointer(decodable.type, decodable.types, options)) resolver.resolveDecoder(decodable);
      }
      return true;
    } catch (e) {
      logger.warn(
        `Skipping ${hook.symbol ?? hook.offset} of ${module}: ${e instanceof Error ? e.message : e}. Correct the struct in 'types' of the hook file.`,
      );
      return false;
    }
  });
}

export function nativeHookKind(stackTrace: PlatformStackTrace, platform: TargetPlatform, options?: NativeHookKindOptions): HookKindDefinition {
  const isAndroid = platform === "android";
  return defineHookKind({
    kind: "native",
    name: "native",
    hooksMethods: false,
    isCollection: isNativeHookCollection,
    supportedSettings: {
      maxStackFrames: true,
      nativeStackTrace: true,
      javaStackTrace: isAndroid,
      callerFilter: true,
      installEarly: isAndroid,
    },
    normalizeCollection: ({ module, hooks }, settings, hookFileTypes) => {
      const types = withParsedCStructs(hookFileTypes);
      const declarations = hooks
        .map((hook) => normalizeNativeHook(hook, module, settings))
        .filter((hook) => !skipBlockedFunction(hook, platform))
        .map((hook) => applyTypeDefinitions(hook, types, options?.platformCType));
      return skipHooksWithInvalidStructs(skipHooksWithUnknownTypes(declarations, module, options?.isPlatformType), module, options);
    },
    finalizeHook: (hook) => finalizeNativeHook(hook, platform),
    createManager: (frookyAgent) => new NativeHookManager(stackTrace, frookyAgent, options),
    describeTarget: (hook) => describeNativeTarget(hook.module, hook),
    lookupKey: (hook) => hook.module,
    describeLookup: (hook) => `Module ${describeLookupName(hook.module)}`,
  });
}
