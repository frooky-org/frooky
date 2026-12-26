import type { HookKindDefinition } from "../../shared/hook/hookKind";
import { defineHookKind } from "../../shared/hook/hookKind";
import { isJavaHookCollection, normalizeJavaHook } from "../../shared/input/inputJavaHookCollection";
import { AndroidStackTrace } from "../androidStackTrace";
import { filterBlockedMethods } from "./hook/javaBlockedMethods";
import { JavaHookManager } from "./hook/javaHookManager";
import { logTypeName } from "../../shared/logTypeName";

export function javaHookKind(): HookKindDefinition {
  return defineHookKind({
    kind: "java",
    name: "Java",
    hooksMethods: true,
    isCollection: isJavaHookCollection,
    supportedSettings: {
      maxStackFrames: true,
      nativeStackTrace: false,
      javaStackTrace: true,
      callerFilter: true,
      installEarly: false,
    },
    normalizeCollection: (collection, settings, types) =>
      collection.hooks
        .map((hook) => normalizeJavaHook(collection.javaClass, hook, settings, collection.classLoader, collection.includeSubclasses))
        .map((hook) => (Object.keys(types.settings).length > 0 ? { ...hook, settingsByType: types.settings } : hook))
        .map(filterBlockedMethods)
        .filter((hook) => hook !== null),
    createManager: (frookyAgent) => new JavaHookManager(AndroidStackTrace, frookyAgent),
    describeTarget: (hook) => `${logTypeName(hook.javaClass)}.${hook.method}`,
    lookupKey: (hook) => `${hook.javaClass}${hook.classLoader ? `@${hook.classLoader}` : ""}${hook.includeSubclasses ? "+subclasses" : ""}`,
    describeLookup: (hook) =>
      `Java class '${logTypeName(hook.javaClass)}'${hook.classLoader ? ` from class loader '${logTypeName(hook.classLoader)}'` : ""}`,
  });
}
