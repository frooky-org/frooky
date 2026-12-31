import type { ObjcHookDeclaration } from "../../shared/hook/hookDeclaration";
import type { HookKindDefinition } from "../../shared/hook/hookKind";
import { defineHookKind, describeLookupName } from "../../shared/hook/hookKind";
import { reportSkippedHook } from "../../shared/hook/skippedHooks";
import { describeObjcTarget, isObjcHookCollection, normalizeObjcHook } from "../../shared/input/inputObjcHookCollection";
import { hasTypes } from "../../shared/input/inputTypes";
import { logger } from "../../shared/logger";
import { usableTypes } from "../../shared/native/hookFileTypes";
import { IosStackTrace } from "../iosStackTrace";
import { IOS_NATIVE_REGISTRY } from "../native/decoders/framework/iosNativeRegistry";
import { ObjcHookManager } from "./hook/objcHookManager";

const NSOBJECT_SUBCLASSES_REASON =
  "nearly every class extends it, so 'includeSubclasses: true' would hook the whole process and stall or crash the app: name a class below it";

function wouldHookEverySubclass({ objcClass, method, includeSubclasses }: ObjcHookDeclaration): boolean {
  if (!includeSubclasses || objcClass !== "NSObject") return false;
  logger.warn(`Skipping hook for ${describeObjcTarget(objcClass, method)}: ${NSOBJECT_SUBCLASSES_REASON}.`);
  reportSkippedHook({ kind: "objc", target: { objcClass, method }, reason: NSOBJECT_SUBCLASSES_REASON });
  return true;
}

export function objcHookKind(): HookKindDefinition {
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
        .map((hook) => (hasTypes(types) ? { ...hook, types } : hook))
        .filter((hook) => !wouldHookEverySubclass(hook));
    },
    createManager: (frookyAgent) => new ObjcHookManager(IosStackTrace, frookyAgent),
    describeTarget: (hook) => describeObjcTarget(hook.objcClass, hook.method),
    lookupKey: (hook) => hook.objcClass,
    describeLookup: (hook) => `Objective-C class ${describeLookupName(hook.objcClass)}`,
  });
}
