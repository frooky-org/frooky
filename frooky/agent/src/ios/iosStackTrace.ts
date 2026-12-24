import { nativeStackFrames } from "../shared/gum/nativeStackTrace";
import type { HookSettings } from "../shared/frookySettings";
import type { HookStackTrace, PlatformStackTrace, StackTraceRequest } from "../shared/platformStackTrace";

// Objective-C and Swift methods appear as native frames; callerFilter matches the direct caller itself, before it asks for a stack trace.
export const IosStackTrace: PlatformStackTrace = {
  build(settings: HookSettings, request: StackTraceRequest): HookStackTrace {
    const { maxStackFrames: limit, nativeStackTrace } = settings;
    const { ctx, unsafeContext } = request;
    if (!nativeStackTrace || ctx === undefined || limit <= 0) return { javaStackTrace: [], nativeStackTrace: [] };
    if (unsafeContext === "signal-stack" || unsafeContext === "low-stack") {
      return { javaStackTrace: [], nativeStackTrace: [], skipped: unsafeContext };
    }
    return { javaStackTrace: [], nativeStackTrace: nativeStackFrames(ctx, limit) };
  },
};
