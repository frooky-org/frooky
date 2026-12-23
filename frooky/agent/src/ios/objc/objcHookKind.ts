import type { HookKindDefinition } from "../../shared/hook/hookKind";
import { defineHookKind, describeLookupName } from "../../shared/hook/hookKind";
import { describeObjcTarget, isObjcHookCollection, normalizeObjcHook } from "../../shared/inputParsing/inputObjcHookCollection";
import { hasTypes } from "../../shared/inputParsing/inputTypes";
import { usableTypes } from "../../shared/native/hookFileTypes";
import { IosStackTrace } from "../iosStackTrace";
import { IOS_NATIVE_REGISTRY } from "../native/decoders/iosNativeRegistry";
import type { SwiftFieldsOf } from "./decoders/objcDecoderResolver";
import { ObjcHookManager } from "./hook/objcHookManager";

export function objcHookKind(swiftFieldsOf: SwiftFieldsOf): HookKindDefinition {
  return defineHookKind({
    kind: "objc",
    name: "Objective-C",
    hooksMethods: true,
    isCollection: isObjcHookCollection,
    supportedSettings: {
      maxStackFrames: true,
      nativeStackTrace: true,
      javaStackTrace: false,
      callerFilter: true,
      installEarly: false,
    },
    normalizeCollection: (collection, settings, hookFileTypes) => {
      const types = usableTypes(hookFileTypes, IOS_NATIVE_REGISTRY);
      return collection.hooks
        .map((hook) => normalizeObjcHook(collection.objcClass, hook, settings, collection.includeSubclasses))
        .map((hook) => (hasTypes(types) ? { ...hook, types } : hook));
    },
    createManager: (frookyAgent) => new ObjcHookManager(IosStackTrace, frookyAgent, { swiftFieldsOf }),
    describeTarget: (hook) => describeObjcTarget(hook.objcClass, hook.method),
    lookupKey: (hook) => hook.objcClass,
    describeLookup: (hook) => `Objective-C class ${describeLookupName(hook.objcClass)}`,
  });
}
