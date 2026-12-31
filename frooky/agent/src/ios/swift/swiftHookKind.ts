import type { HookKindDefinition } from "../../shared/hook/hookKind";
import { defineHookKind, describeLookupName } from "../../shared/hook/hookKind";
import { describeSwiftTarget, isSwiftHookCollection, normalizeSwiftHook } from "../../shared/input/inputSwiftHookCollection";
import { IosStackTrace } from "../iosStackTrace";
import { SwiftHookManager } from "./hook/swiftHookManager";

export function swiftHookKind(): HookKindDefinition {
  return defineHookKind({
    kind: "swift",
    name: "Swift",
    hooksMethods: true,
    isCollection: isSwiftHookCollection,
    supportedSettings: {
      maxStackFrames: true,
      nativeStackTrace: true,
      javaStackTrace: false,
      callerFilter: true,
      installEarly: false,
    },
    normalizeCollection: (collection, settings, types) =>
      collection.hooks
        .map((hook) => normalizeSwiftHook(collection.swiftType, hook, settings, collection.includeSubclasses))
        .map((hook) => (Object.keys(types.settings).length > 0 ? { ...hook, settingsByType: types.settings } : hook)),
    createManager: (frookyAgent) => new SwiftHookManager(IosStackTrace, frookyAgent),
    describeTarget: (hook) => describeSwiftTarget(hook.swiftType, hook.method),
    lookupKey: (hook) => hook.swiftType,
    describeLookup: (hook) => `Swift type ${describeLookupName(hook.swiftType)}`,
  });
}
