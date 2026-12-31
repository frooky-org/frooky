import type { ResolvedDecoder } from "./decoderChain";
import type { DecodedValue } from "./decodedValue";
import type { DecoderArgValues } from "./decoderArgs";
import type { DecodingLimits } from "../../frookySettings";

export const MAX_DEPTH_MARKER = "[max depth reached]";
export const MAX_ITEMS_PER_VALUE_MARKER = "[max items per value reached]";

// Caps total expanded elements per value to prevent maxItems ** maxDepth blowups
// and exhausting ART's 51,200 JNI global reference limit.
export const MAX_ITEMS_PER_VALUE = 20_000;

// More than this could end or freeze the app, so a hook file can't raise a limit above it. A level takes up to 4 KB of the stack of
// the thread, which has 512 KB on iOS. A wrong length of a buffer in C lets frooky read as much as `maxLength` allows.
export const HIGHEST_LIMITS: Readonly<DecodingLimits> = {
  maxDepth: 50,
  maxItems: MAX_ITEMS_PER_VALUE,
  maxLength: 64 * 1024 * 1024,
  maxBytesRead: 256 * 1024 * 1024,
};

let itemsLeft = Infinity;

// Saves and restores the outer budget so re-entrant hooks (e.g. inside toString) get their own.
export function decodeWithItemBudget<TValue>(decoder: ResolvedDecoder<TValue>, value: TValue, args?: DecoderArgValues): DecodedValue {
  const outer = itemsLeft;
  itemsLeft = MAX_ITEMS_PER_VALUE;
  try {
    return decoder.decode(value, args);
  } finally {
    itemsLeft = outer;
  }
}

export function expansionLimit(settings: Pick<DecodingLimits, "maxDepth" | "maxItems">): string | null {
  if (settings.maxDepth <= 0) return MAX_DEPTH_MARKER;
  if (itemsLeft < settings.maxItems) return MAX_ITEMS_PER_VALUE_MARKER;
  itemsLeft -= settings.maxItems;
  return null;
}
