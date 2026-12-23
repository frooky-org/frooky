import type { HookKindDefinition } from "../../shared/hook/hookKind";
import { defineHookKind, describeLookupName } from "../../shared/hook/hookKind";
import { describeSwiftTarget, isSwiftHookCollection, normalizeSwiftHook, swiftTypeOf } from "../../shared/inputParsing/inputSwiftHookCollection";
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
    normalizeCollection: (collection, settings, types) => {
      const swiftType = swiftTypeOf(collection);
      return collection.hooks
        .map((hook) => normalizeSwiftHook(swiftType, hook, settings))
        .map((hook) => (Object.keys(types.settings).length > 0 ? { ...hook, settingsByType: types.settings } : hook));
    },
    createManager: (frookyAgent) => new SwiftHookManager(IosStackTrace, frookyAgent),
    describeTarget: (hook) => describeSwiftTarget(hook.swiftType, hook.method),
    lookupKey: (hook) => hook.swiftType,
    describeLookup: (hook) => `Swift ${hook.swiftKind} ${describeLookupName(hook.swiftType)}`,
  });
}
