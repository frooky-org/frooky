import type { HookKindDefinition } from "../hook/hookKind";
import { defineHookKind, describeLookupName } from "../hook/hookKind";
import { describeNativeTarget, isNativeHookCollection, normalizeNativeHook } from "../input/inputNativeHookCollection";
import { hasTypes } from "../input/inputTypes";
import type { TargetPlatform } from "../platform";
import type { PlatformStackTrace } from "../platformStackTrace";
import { finalizeNativeHook, skipBlockedFunction } from "./hook/nativeHookChecks";
import type { NativeRegistry } from "./decoders/framework/nativeRegistry";
import { EMPTY_NATIVE_REGISTRY } from "./decoders/framework/nativeRegistry";
import { NativeHookManager } from "./hook/nativeHookManager";
import { skipHooksWithUnknownTypes, usableTypes, withTypes } from "./hookFileTypes";
import { CTypes } from "./nativeTypes";

export function nativeHookKind(
  stackTrace: PlatformStackTrace,
  platform: TargetPlatform,
  registry: NativeRegistry = EMPTY_NATIVE_REGISTRY,
  watchExceptions?: () => void,
): HookKindDefinition {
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
      const types = usableTypes(hookFileTypes, registry);
      const declarations = hooks
        .map((hook) => normalizeNativeHook(hook, module, settings))
        .filter((hook) => !skipBlockedFunction(hook, platform))
        .map((hook) => ({ ...withTypes(hook, registry, types), ...(!(hook.params && hook.returns) && hasTypes(types) && { types }) }));
      return skipHooksWithUnknownTypes(declarations, module, new CTypes(registry, types.definitions));
    },
    finalizeHook: (hook) => finalizeNativeHook(hook, platform),
    createManager: (frookyAgent) => new NativeHookManager(stackTrace, frookyAgent, registry, watchExceptions),
    describeTarget: (hook) => describeNativeTarget(hook.module, hook),
    lookupKey: (hook) => hook.module,
    describeLookup: (hook) => `Module ${describeLookupName(hook.module)}`,
  });
}
