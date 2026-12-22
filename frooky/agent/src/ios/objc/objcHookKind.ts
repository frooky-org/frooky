import type { HookKindDefinition } from "../../shared/hook/hookKind";
import { defineHookKind, describeLookupName } from "../../shared/hook/hookKind";
import { describeObjcTarget, isObjcHookCollection, normalizeObjcHook } from "../../shared/inputParsing/inputObjcHookCollection";
import { IosStackTrace } from "../iosStackTrace";
import { ObjcHookManager } from "./hook/objcHookManager";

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
    normalizeCollection: (collection, settings) =>
      collection.hooks.map((hook) => normalizeObjcHook(collection.objcClass, hook, settings, collection.includeSubclasses)),
    createManager: (frookyAgent) => new ObjcHookManager(IosStackTrace, frookyAgent),
    describeTarget: (hook) => describeObjcTarget(hook.objcClass, hook.method),
    lookupKey: (hook) => hook.objcClass,
    describeLookup: (hook) => `Objective-C class ${describeLookupName(hook.objcClass)}`,
  });
}
