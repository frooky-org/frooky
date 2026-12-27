import type { UnsafeContext } from "./output/frookyOutput";
import type { HookSettings } from "./frookySettings";

export type { UnsafeContext };

export interface HookStackTrace {
  java: string[];
  native: string[];
  skipped?: UnsafeContext;
}

export const EMPTY_STACK_TRACE: HookStackTrace = Object.freeze({
  java: [],
  native: [],
});

export interface StackTraceRequest {
  ctx?: CpuContext;
  unsafeContext?: UnsafeContext;
  // Then the first Java frame is the hooked method itself, and `callerFilter` searches the Java stack.
  isJavaHook: boolean;
}

export interface PlatformStackTrace {
  prepare?(): void;
  // Throws FilterMismatchError if the `callerFilter` of a Java hook does not match.
  build(settings: HookSettings, request: StackTraceRequest): HookStackTrace;
}

export function needsStackTrace(settings: HookSettings): boolean {
  return settings.javaStackTrace || settings.nativeStackTrace;
}
