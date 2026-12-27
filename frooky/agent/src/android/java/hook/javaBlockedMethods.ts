import type { JavaHookDeclaration } from "../../../shared/hook/hookDeclaration";
import { reportSkippedHook } from "../../../shared/hook/skippedHooks";
import { logger } from "../../../shared/logger";
import { logTypeName, logTypeNames } from "../../../shared/logTypeName";

type BlockedMethod = {
  javaClass: string;
  method: string;
  params?: string[];
  reason: string;
};

const CALLER_LOADER_REASON = "it uses its caller's class loader, which the hook turns into the boot class loader, so it doesn't find the app's";
const LOAD_REASON =
  "it loads the library for its caller's class loader, which the hook turns into the boot class loader, so the app's native methods aren't found in it";

// Methods whose hooks crash or break ART/app execution regardless of hook-file settings.
const BLOCKED_METHODS: BlockedMethod[] = [
  {
    javaClass: "java.lang.String",
    method: "$init",
    reason:
      "ART runs a String constructor as a java.lang.StringFactory method, so the hook never runs, and on Android 12 the app aborts as ART finds no StringFactory method for the hooked constructor. Hook the newStringFrom* methods of java.lang.StringFactory instead",
  },
  {
    javaClass: "java.lang.Object",
    method: "$init",
    reason: "every object allocation in the runtime calls Object.<init>, hooking it floods the event log and destabilizes ART",
  },
  {
    javaClass: "java.lang.Object",
    method: "getClass",
    reason:
      "frida-java-bridge checks the type of an object with Class.isInstance(), which calls getClass() itself on Android 12 and 14, so the hook calls itself until the thread's stack overflows",
  },
  { javaClass: "java.lang.Class", method: "forName", params: ["java.lang.String"], reason: `${CALLER_LOADER_REASON} classes` },
  { javaClass: "java.lang.System", method: "loadLibrary", reason: `${CALLER_LOADER_REASON} native libraries` },
  { javaClass: "java.lang.Runtime", method: "loadLibrary", params: ["java.lang.String"], reason: `${CALLER_LOADER_REASON} native libraries` },
  { javaClass: "java.lang.System", method: "load", reason: LOAD_REASON },
  { javaClass: "java.lang.Runtime", method: "load", params: ["java.lang.String"], reason: LOAD_REASON },
  ...["AtomicIntegerFieldUpdater", "AtomicLongFieldUpdater", "AtomicReferenceFieldUpdater"].map((updater) => ({
    javaClass: `java.util.concurrent.atomic.${updater}`,
    method: "newUpdater",
    reason: "it checks its caller's access to the field, which the hook turns into the updater class, so it throws IllegalAccessException",
  })),
  ...[
    { javaClass: "dalvik.system.VMStack", method: "getStackClass2" },
    { javaClass: "sun.reflect.Reflection", method: "getCallerClass" },
  ].map((target) => ({
    ...target,
    reason: "the hook adds a frame, so it returns the wrong caller and e.g. Class.forName() doesn't find the app's classes",
  })),
];

export function findBlockedMethod(javaClass: string, method: string, paramTypes?: string[]): BlockedMethod | undefined {
  return BLOCKED_METHODS.find(
    (blocked) =>
      blocked.javaClass === javaClass &&
      blocked.method === method &&
      (!blocked.params || (paramTypes !== undefined && blocked.params.join(",") === paramTypes.join(","))),
  );
}

export function warnBlockedMethod(javaClass: string, method: string, blocked: BlockedMethod, paramTypes?: string[]): void {
  const target = blocked.params && paramTypes ? `${method}(${logTypeNames(paramTypes)})` : method;
  logger.warn(`Skipping hook for java method '${target}' from class '${logTypeName(javaClass)}': ${blocked.reason}.`);
  reportSkippedHook({
    kind: "java",
    target: { javaClass, method, ...(blocked.params && paramTypes && { params: paramTypes.map(logTypeName) }) },
    reason: blocked.reason,
  });
}

export const OBJECT_SUBCLASSES_REASON =
  "every Java class extends 'java.lang.Object', so 'includeSubclasses: true' on it would hook the whole VM and stall or crash the app";

export function warnObjectSubclasses(method: string, paramTypes?: string[]): void {
  const target = paramTypes ? `${method}(${logTypeNames(paramTypes)})` : method;
  logger.warn(`Skipping hook for java method '${target}' from class 'java.lang.Object': ${OBJECT_SUBCLASSES_REASON}.`);
  reportSkippedHook({
    kind: "java",
    target: { javaClass: "java.lang.Object", method, ...(paramTypes && { params: paramTypes.map(logTypeName) }) },
    reason: OBJECT_SUBCLASSES_REASON,
  });
}

export function filterBlockedMethods(hook: JavaHookDeclaration): JavaHookDeclaration | null {
  const paramTypes = hook.params?.map((param) => param.type);
  if (hook.includeSubclasses && hook.javaClass === "java.lang.Object") {
    warnObjectSubclasses(hook.method, paramTypes);
    return null;
  }
  const blocked = findBlockedMethod(hook.javaClass, hook.method, paramTypes);
  if (!blocked) return hook;
  warnBlockedMethod(hook.javaClass, hook.method, blocked, paramTypes);
  return null;
}
