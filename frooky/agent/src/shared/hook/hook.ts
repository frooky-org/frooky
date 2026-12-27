import type { Param, RetType } from "../decoders/framework/decodable";
import type { HookKind, MethodType } from "../output/frookyOutput";
import type { HookSettings, BaseDecoderSettings } from "../frookySettings";

export type { HookKind, MethodType };

export interface Hook {
  hookSettings: HookSettings;
  decoderSettings: BaseDecoderSettings;
  params?: Param[];
  returns?: RetType;
  filteredCalls?: number;
  recordedCalls?: number;
  // Made while frooky records another call, by a `toString()` of the app or by frooky itself.
  unrecordedCalls?: number;
  // Summed whole-ms Date.now() deltas: avoids the 10x overhead of NativeFunction clock_gettime().
  decodeMs?: number;
  // Counts calls dropped in native code before reaching JS (see NativeFilteredListener).
  nativeFilteredCalls?: () => number;
  // The id of the hook file, and the JSON text of `hookFiles` in the events. Set when the hook is installed.
  hookFile?: string;
  hookFilesText?: string;
}

export function filteredCallCount(hook: Hook): number {
  return (hook.filteredCalls ?? 0) + (hook.nativeFilteredCalls?.() ?? 0);
}

export function keepNativeFilteredCalls(hook: Hook): void {
  hook.filteredCalls = filteredCallCount(hook);
  hook.nativeFilteredCalls = undefined;
}

// The counters are stored directly on the hook because they run on hot paths.
export function countRecordedCall(hook: Hook, decodeMs: number): void {
  hook.recordedCalls = (hook.recordedCalls ?? 0) + 1;
  hook.decodeMs = (hook.decodeMs ?? 0) + decodeMs;
}

export function countUnrecordedCall(hook: Hook): void {
  hook.unrecordedCalls = (hook.unrecordedCalls ?? 0) + 1;
}

export function countFilteredCall(hook: Hook): void {
  hook.filteredCalls = (hook.filteredCalls ?? 0) + 1;
}
