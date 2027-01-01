import type { NativeCrash } from "./gum/androidCrashHandler";
import { watchCrashes } from "./gum/androidCrashHandler";
import { describeAddress, symbolAt } from "./gum/symbolNames";
import { logger } from "./logger";
import { CURRENT_PLATFORM } from "./platform";

export interface CrashReport {
  type: string;
  address: string;
  backtrace: CrashFrame[];
  hooks: string[];
}

interface CrashFrame {
  frame: string;
  hook?: string;
}

export interface CrashHookLookup {
  // Runs in the signal handler for every native exception: address comparisons only, no allocation.
  isInHookedCode(address: NativePointer): boolean;
  describeHooksInModulesOf(addresses: NativePointer[]): string[];
  describeHookedFunctionAt(address: NativePointer): string | undefined;
}

export function combineCrashHookLookups(lookups: CrashHookLookup[]): CrashHookLookup {
  return {
    isInHookedCode(address: NativePointer): boolean {
      for (let i = 0; i < lookups.length; i++) {
        if (lookups[i].isInHookedCode(address)) return true;
      }
      return false;
    },
    describeHooksInModulesOf: (addresses) => [...new Set(lookups.flatMap((lookup) => lookup.describeHooksInModulesOf(addresses)))],
    describeHookedFunctionAt(address: NativePointer): string | undefined {
      for (const lookup of lookups) {
        const description = lookup.describeHookedFunctionAt(address);
        if (description !== undefined) return description;
      }
      return undefined;
    },
  };
}

const MAX_BACKTRACE_FRAMES = 16;

// An app can handle access violations itself, so only report those that fault inside hooked code.
export function isReportableException(type: string, inHookedCode: boolean): boolean {
  if (type === "access-violation") return inHookedCode;
  return type === "abort" || type === "illegal-instruction" || type === "arithmetic";
}

// Frida's detached crash info is empty for some crashes (e.g. ART JNI aborts) and does not name hooks.
export function installCrashReporter(hooks: CrashHookLookup, report: (crash: CrashReport) => void): void {
  // Under V8, an exception handler causes hooks on functions like libc strlen to SIGTRAP inside Frida's agent.
  if (Script.runtime === "V8") {
    logger.info("Native crash reporter disabled under V8: crashes are reported without the hooked functions involved.");
    return;
  }
  let reported = false;
  const onException = ({ type, address, backtrace }: NativeCrash) => {
    // Runs on the thread's small signal stack, on iOS for every exception; filter before backtracing or symbolizing, which would
    // overflow that stack under QuickJS.
    if (reported) return;
    try {
      if (!isReportableException(type, hooks.isInHookedCode(address))) return;
      let frames: NativePointer[] = [];
      try {
        frames = backtrace();
      } catch (_) {
        // Report without a backtrace.
      }
      // Backtrace omits the faulting instruction; keep frames in modules or out-of-module hook callbacks.
      const addresses = [address, ...frames].filter((each) => symbolAt(each).moduleName !== null || hooks.isInHookedCode(each));
      const hookedCode = hooks.describeHooksInModulesOf(addresses);
      reported = true;
      report({
        type,
        address: describeAddress(address),
        backtrace: addresses
          .slice(0, MAX_BACKTRACE_FRAMES)
          .map((each) => ({ frame: describeAddress(each), hook: hooks.describeHookedFunctionAt(each) })),
        hooks: hookedCode,
      });
    } catch (_) {
      // The crash reporter must never throw.
    }
  };
  if (CURRENT_PLATFORM === "android" && watchCrashes(onException)) return;
  Process.setExceptionHandler(({ type, address, context }) => {
    onException({ type, address, backtrace: () => Thread.backtrace(context, Backtracer.FUZZY) });
    // Pass the fault on to the default signal handler.
    return false;
  });
}
