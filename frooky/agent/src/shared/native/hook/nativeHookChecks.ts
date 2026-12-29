import type { NativeHookDeclaration } from "../../hook/hookDeclaration";
import { reportSkippedHook } from "../../hook/skippedHooks";
import { describeNativeTarget } from "../../input/inputNativeHookCollection";
import { logger } from "../../logger";
import type { TargetPlatform } from "../../platform";
import { CURRENT_PLATFORM } from "../../platform";

const HIGH_FREQUENCY_LIBC_SYMBOLS = new Set(["open", "openat", "close", "read", "write", "mprotect", "malloc", "free", "memcpy", "memset"]);

// On iOS, libSystem.B.dylib re-exports C library symbols from libsystem_*.dylib.
export function isLibcModule(moduleName: string, platform: TargetPlatform = CURRENT_PLATFORM): boolean {
  const name = moduleName.toLowerCase().replace(/\.(so|dylib)$/, "");
  return platform === "ios" ? name === "libsystem.b" || name.startsWith("libsystem_") : name === "libc";
}

function isModule(moduleName: string, library: string): boolean {
  const normalized = moduleName.toLowerCase();
  return normalized === library || normalized === library.replace(/\.so$/, "");
}

type BlockedFunction = {
  // "libc.so" matches the platform's C library via isLibcModule().
  module: string;
  symbol: string;
  platforms: readonly TargetPlatform[];
  reason: string;
  runtime?: ScriptRuntime;
  stackTraceOnly?: boolean;
  // What to hook to learn the same.
  instead?: string;
};

const ALLOCATOR_REASON = "Frida's memory allocator calls it itself while it holds its lock, so the hook can hang the app";

const ANDROID: readonly TargetPlatform[] = ["android"];
// iOS entries are blocked as a precaution without direct measurement.
const ANDROID_AND_IOS: readonly TargetPlatform[] = ["android", "ios"];

// Functions where hooking crashes or hangs the app (measured on Android under QuickJS and V8).
const BLOCKED_FUNCTIONS: BlockedFunction[] = [
  {
    module: "libc.so",
    symbol: "pthread_getspecific",
    platforms: ANDROID_AND_IOS,
    reason: "Frida's Interceptor uses it itself, so installing the hook hangs the app",
  },
  {
    module: "libc.so",
    symbol: "pthread_setspecific",
    platforms: ANDROID_AND_IOS,
    reason: "Frida's Interceptor uses it itself, so installing the hook hangs the app",
  },
  // Two names of the same function on 64-bit Android.
  ...["mmap", "mmap64"].map((symbol) => ({
    module: "libc.so",
    symbol,
    platforms: ANDROID_AND_IOS,
    reason: ALLOCATOR_REASON,
    instead: "Hook 'open' or 'openat' to see which files the app opens",
  })),
  { module: "libc.so", symbol: "munmap", platforms: ANDROID_AND_IOS, reason: ALLOCATOR_REASON },
  // iOS doesn't have it.
  { module: "libc.so", symbol: "mremap", platforms: ANDROID, reason: ALLOCATOR_REASON },
  // Android linker namespaces; iOS dlopen in libdyld.dylib has no namespace check.
  {
    module: "libdl.so",
    symbol: "dlopen",
    platforms: ANDROID,
    reason:
      "the linker picks the namespace by the caller's address, which the hook changes, so loading system libraries (e.g. graphics drivers) fails",
  },
  // V8 itself calls these during hook execution.
  {
    module: "libc.so",
    symbol: "memset",
    runtime: "V8",
    platforms: ANDROID_AND_IOS,
    reason: "V8 calls it itself while it runs a hook, which re-enters V8 and crashes the app",
  },
  {
    module: "libc.so",
    symbol: "clock_gettime",
    runtime: "V8",
    platforms: ANDROID_AND_IOS,
    reason: "V8 calls it itself while it runs a hook, which re-enters V8 and crashes the app",
  },
  // Called from ART's libsigchain.so.
  { module: "libc.so", symbol: "sigprocmask", platforms: ANDROID, stackTraceOnly: true, reason: "the native stack walk crashes the app in it" },
];

function findBlockedFunction(hook: NativeHookDeclaration, platform: TargetPlatform = CURRENT_PLATFORM): BlockedFunction | undefined {
  if (!hook.symbol) return undefined;
  return BLOCKED_FUNCTIONS.find(
    (blocked) =>
      blocked.symbol === hook.symbol &&
      blocked.platforms.includes(platform) &&
      (blocked.module === "libc.so" ? isLibcModule(hook.module, platform) : isModule(hook.module, blocked.module)) &&
      (!blocked.runtime || blocked.runtime === Script.runtime),
  );
}

export function skipBlockedFunction(hook: NativeHookDeclaration, platform: TargetPlatform = CURRENT_PLATFORM): boolean {
  const blocked = findBlockedFunction(hook, platform);
  if (!blocked || blocked.stackTraceOnly) return false;
  const instead = blocked.runtime ? "Use the default QuickJS runtime to hook it" : blocked.instead;
  const hint = instead ? ` ${instead}.` : "";
  const unmeasured = platform === "ios" ? " This was measured on Android; on iOS the hook is skipped as a precaution." : "";
  logger.warn(`Skipping hook for native function '${hook.symbol}' from module '${hook.module}': ${blocked.reason}.${hint}${unmeasured}`);
  reportSkippedHook({ kind: "native", target: { module: hook.module, symbol: hook.symbol }, reason: blocked.reason });
  return true;
}

function disableBlockedStackTraces(hook: NativeHookDeclaration, platform: TargetPlatform): NativeHookDeclaration {
  const blocked = findBlockedFunction(hook, platform);
  if (!blocked?.stackTraceOnly) return hook;
  const { hookSettings: settings } = hook;
  if (!settings.nativeStackTrace && !settings.javaStackTrace) return hook;
  logger.warn(`No stack traces for native function '${hook.symbol}' from module '${hook.module}': ${blocked.reason}.`);
  return { ...hook, hookSettings: { ...settings, nativeStackTrace: false, javaStackTrace: false } };
}

export function applyBlockedFunctions(hook: NativeHookDeclaration, platform: TargetPlatform = CURRENT_PLATFORM): NativeHookDeclaration | null {
  if (skipBlockedFunction(hook, platform)) return null;
  return disableBlockedStackTraces(hook, platform);
}

export function finalizeNativeHook(hook: NativeHookDeclaration, platform: TargetPlatform = CURRENT_PLATFORM): NativeHookDeclaration {
  const adjusted = disableBlockedStackTraces(hook, platform);
  warnOnHighFrequencyLibcHook(adjusted, platform);
  noteEarlyPlatformStackTrace(adjusted, platform);
  return adjusted;
}

export function warnOnHighFrequencyLibcHook(hook: NativeHookDeclaration, platform: TargetPlatform = CURRENT_PLATFORM): void {
  if (!hook.symbol || !HIGH_FREQUENCY_LIBC_SYMBOLS.has(hook.symbol) || !isLibcModule(hook.module, platform)) {
    return;
  }

  if (hook.hookSettings.nativeStackTrace || hook.hookSettings.javaStackTrace) {
    logger.warn(
      `Capturing stack traces on high-frequency libc function '${hook.symbol}' in '${hook.module}' can cause recursive stack unwinding or crashes. Keep stack traces disabled for low-level functions.`,
    );
  }

  const { callerFilter, installEarly } = hook.hookSettings;
  // A `not` filter also matches code outside any module, such as Frida's own, which calls e.g. write() while it holds a lock.
  if (platform !== "android" || (callerFilter !== null && !("not" in callerFilter))) return;
  if (installEarly) {
    const filtering = callerFilter === null ? "without a callerFilter" : "with a callerFilter that only excludes callers ('not')";
    logger.warn(
      `Early hooking enabled for high-frequency libc function '${hook.symbol}' in '${hook.module}' ${filtering}. This can cause deadlocks or ANRs (Application Not Responding) during app bootstrap. Specify a callerFilter for the callers to record, e.g. { equals: libapp.so }.`,
    );
  } else if (hook.symbol === "write") {
    logger.warn(
      `The hook on 'write' in '${hook.module}' can freeze the app: Frida calls it itself while it holds a lock that the hook waits for. Specify a callerFilter for the callers to record, e.g. { equals: libapp.so }.`,
    );
  }
}

function noteEarlyPlatformStackTrace(hook: NativeHookDeclaration, platform: TargetPlatform = CURRENT_PLATFORM): void {
  if (platform !== "android" || !hook.hookSettings.installEarly || !hook.hookSettings.javaStackTrace) return;
  logger.info(
    `${describeNativeTarget(hook.module, hook)} has installEarly: true and javaStackTrace: its calls before targetReady get native frames, but no Java frames (skipped: before-ready), as walking the Java stack of a thread that is still attaching to the Java VM crashes the app.`,
  );
}
