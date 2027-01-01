import type { Cached } from "../cache";
import { byAddress, cached, lazy } from "../cache";
import { unwoundCalls } from "../hook/unwoundCalls";
import { moduleRegistry } from "./moduleRegistry";
import { isLinkerBusy, threadStack } from "./unsafeContext";

// Frida 17 accepts { backtracer, limit } (not in @types/frida-gum yet).
type BacktraceWithOptions = (context: CpuContext | undefined, options: { backtracer: Backtracer; limit: number }) => NativePointer[];
const backtrace = Thread.backtrace as unknown as BacktraceWithOptions;

// DebugSymbol.fromAddress() takes up to 5 ms per frame on Android, and return addresses recur.
const MAX_CACHED_SYMBOLS = 10_000;

// Frida names an address "name+0x12" on Android, and "0x12" in a module without a symbol for it.
const TRAILING_OFFSET = /(^|\+)0x([0-9a-f]+)$/;

// A call that never returns, e.g. of exit(), can be the last instruction of its function. Its return address is then the
// start of the next function, so the symbol is looked up at the byte before it, which is part of the call.
export const formatNativeFrame: Cached<NativePointer, string> = cached(
  (returnAddress: NativePointer) => {
    forgetUnloadedFrames();
    const { name, moduleName } = DebugSymbol.fromAddress(returnAddress.sub(1));
    const symbol = name?.replace(TRAILING_OFFSET, (_, prefix: string, offset: string) => `${prefix}0x${(parseInt(offset, 16) + 1).toString(16)}`);
    return `${symbol ?? returnAddress} (${moduleName}:${returnAddress})`;
  },
  { ...byAddress, maxEntries: MAX_CACHED_SYMBOLS },
);

// Another library can be loaded at the same address.
const forgetUnloadedFrames = lazy(() => moduleRegistry.onUnloadSync(() => formatNativeFrame.clear()));

// On Linux/Android arm64 with Frida >= 17.24.0, libunwind's elfxx.c treats DT_HASH, DT_SYMTAB and DT_STRTAB as raw
// file offsets when unwinding AArch64 frames without .eh_frame, causing SIGSEGV on ART .oat files whose NOBITS
// segments shift those virtual addresses past their file offsets.
export function requiresFuzzyBacktracer(
  platform: Platform = Process.platform,
  arch: Architecture = Process.arch,
  fridaVersion: string = Frida.version,
): boolean {
  if (platform !== "linux" || arch !== "arm64") return false;
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(fridaVersion);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 17 || (major === 17 && minor >= 24);
}

const forceFuzzyBacktracer = requiresFuzzyBacktracer();

// `fuzzyOnly` avoids Backtracer.ACCURATE, which takes the linker lock via dl_iterate_phdr(). The linker is checked again,
// as another thread can enter it since detectUnsafeContext(), e.g. while the Java stack is captured.
export function nativeStackFrames(ctx: CpuContext, limit: number, fuzzyOnly = false): string[] {
  if (limit <= 0) return [];
  try {
    // GumFuzzyBacktracer on arm64 pushes lr before checking `depth == limit`, so limit=1 misses the check and walks
    // the full stack; request at least 2 from FUZZY and slice to `limit`.
    let frames = fuzzyOnly || forceFuzzyBacktracer || isLinkerBusy() ? [] : backtrace(ctx, { backtracer: Backtracer.ACCURATE, limit });
    if (frames.length === 0) frames = backtrace(ctx, { backtracer: Backtracer.FUZZY, limit: Math.max(limit, 2) });
    frames = frames.slice(0, limit);
    return withoutDetours(ctx, frames, limit).map(formatNativeFrame);
  } catch (_) {
    return [];
  }
}

// The caller of a swizzled method and the frames above it. For the context of a NativeCallback, Frida leaves out the frames
// of the callback itself.
export function swizzledStackFrames(ctx: CpuContext, limit: number): string[] {
  try {
    return withoutDetours(ctx, backtrace(ctx, { backtracer: Backtracer.ACCURATE, limit }), limit).map(formatNativeFrame);
  } catch (_) {
    return [];
  }
}

// Frida's own code is in no loaded module, as it hides its module.
const isDetour = (address: NativePointer): boolean => !moduleRegistry.moduleMap().has(address);

// A swizzled method that is still running is a caller too. The frames of Frida and its JavaScript engine are then between
// those of the method and its caller, so the frames from its caller on are read from the context of its callback.
function withoutDetours(ctx: CpuContext, frames: NativePointer[], limit: number): NativePointer[] {
  if (!unwoundCalls.hasRunCallbacks) return frames;
  const callbacks = unwoundCalls.runningCallbacks();
  if (callbacks.length === 0) return frames;
  const appFrames: NativePointer[] = [];
  let part = frames;
  let from: CpuContext | undefined = ctx;
  while (appFrames.length < limit) {
    const end = part.findIndex(isDetour);
    from = end === -1 ? undefined : callbackAbove(from, callbacks);
    if (from === undefined) {
      appFrames.push(...part);
      break;
    }
    appFrames.push(...part.slice(0, end));
    part = backtrace(from, { backtracer: Backtracer.ACCURATE, limit });
  }
  return appFrames.slice(0, limit);
}

const MAX_FRAME_RECORDS = 2000;

// The frame records of a thread are a linked list, so a callback of another thread isn't in it.
// https://developer.apple.com/documentation/xcode/writing-arm64-code-for-apple-platforms
function callbackAbove(ctx: CpuContext, callbacks: CpuContext[]): CpuContext | undefined {
  const stackEnd = threadStack()?.high;
  if (stackEnd === undefined) return undefined;
  const last = stackEnd.sub(2 * Process.pointerSize);
  const byRecord = new Map(callbacks.map((callback) => [(callback as Arm64CpuContext).fp.toString(), callback]));
  let record = (ctx as Arm64CpuContext).fp;
  if (record.compare(ctx.sp) < 0) return undefined;
  for (let i = 0; i < MAX_FRAME_RECORDS && record.compare(last) <= 0; i++) {
    const next = record.readPointer();
    if (next.compare(record) <= 0) return undefined;
    const callback = byRecord.get(next.toString());
    if (callback) return callback;
    record = next;
  }
  return undefined;
}
