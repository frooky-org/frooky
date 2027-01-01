import Java from "frida-java-bridge";
import { runAsHookCode } from "../../shared/hook/hookCodeGuard";
import { logger } from "../../shared/logger";
import { artVersion } from "./artVersion";
import {
  ART_FUNCTIONS,
  awaitGcInstrumentation,
  hasKnownAccessFlags,
  installJavaHook,
  repairAccessFlags,
  revertJavaHook,
} from "./javaBridgeWorkarounds";

let isPrepared = false;

// Call it before the first Java hook, also one of a user script. Devices with the same version of Android can have different builds of
// ART, so it checks what frooky can't find out at runtime.
export function prepareJavaHooks(): void {
  if (isPrepared) return;
  isPrepared = true;
  awaitGcInstrumentation();
  const problems = findArtProblems();
  if (problems.length === 0) return;
  logger.warn(
    `frooky doesn't know this build of ART (version ${artVersion() ?? "unknown"}), so Java hooks can have problems: ${problems.join("; ")}`,
  );
}

const findInArt = (name: string): NativePointer | null => Process.findModuleByName("libart.so")?.findExportByName(name) ?? null;

export function findArtProblems(find = findInArt, install = installJavaHook): string[] {
  const problems = ART_FUNCTIONS.filter(({ symbols }) => !symbols.every(find)).map(({ without }) => without);
  if (!hasKnownAccessFlags()) problems.push("a hook on a method that is built into ART, e.g. String.equals(), can crash the app");
  if (!seesCalls(install)) problems.push("hooks can miss calls");
  return problems;
}

// Kept, as another thread could still be in it.
const replacements: unknown[] = [];

// Calls a hooked method from Java. Hardly any app calls this method. Undefined if a user script has hooked it.
export function callHookedMethod(onCall: (instance: Java.Wrapper, argument: Java.Wrapper) => void, install = installJavaHook): boolean | undefined {
  return runAsHookCode(() => {
    const OptionalLong = Java.use("java.util.OptionalLong");
    const objects = Java.use("java.util.Objects");
    const method = OptionalLong.equals.overload("java.lang.Object") as Java.Method;
    if (method.implementation !== null) return undefined;
    const [one, same, other] = [1, 1, 2].map((value) => OptionalLong.of(value));
    const isRight = () => Boolean(objects.equals(one, same)) && !objects.equals(one, other);
    install(method, function (this: Java.Wrapper, object: Java.Wrapper) {
      onCall(this, object);
      return this.equals(object);
    });
    let isRightWithHook = false;
    try {
      repairAccessFlags(method, "the method of the check");
      isRightWithHook = isRight();
    } finally {
      replacements.push(method.implementation);
      revertJavaHook(method);
    }
    return isRightWithHook && isRight();
  });
}

// Whether a hook sees a call from Java, and the method works as before with and without it.
function seesCalls(install: typeof installJavaHook): boolean {
  let calls = 0;
  try {
    const isRight = callHookedMethod(() => void calls++, install);
    return isRight === undefined || (isRight && calls === 2);
  } catch (e) {
    logger.debug(`The check of a Java hook failed: ${e}`);
    return false;
  }
}
