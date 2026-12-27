import { textWithMark } from "./decoders/framework/decodedText";

export class FilterMismatchError extends Error {
  static readonly INSTANCE = new FilterMismatchError();
}

// Uses defineProperty so app-supplied keys like `__proto__` cannot mutate the prototype,
// and suffixes duplicate keys (`key #2`) to avoid dropping entries.
export function addEntry(target: Record<string, unknown>, key: string, value: unknown): void {
  let unique = key;
  for (let n = 2; Object.prototype.hasOwnProperty.call(target, unique); n++) unique = `${key} #${n}`;
  Object.defineProperty(target, unique, { value, writable: true, enumerable: true, configurable: true });
}

export function cached<V>(create: (key: string) => V): (key: string) => V {
  const values = new Map<string, V>();
  return (key) => {
    if (!values.has(key)) values.set(key, create(key));
    return values.get(key)!;
  };
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, val) =>
    val && typeof val === "object" && !Array.isArray(val)
      ? Object.fromEntries(
          Object.keys(val)
            .sort()
            .map((k) => [k, val[k]]),
        )
      : val,
  );
}

// A JSON number is exact up to 2^53, a larger integer is text. In QuickJS, `Number()` would read a UInt64 as signed.
export function exactInteger(value: Int64 | UInt64 | bigint | number | string): number | string {
  const number = value instanceof Int64 || value instanceof UInt64 ? value.toNumber() : Number(value);
  return Number.isSafeInteger(number) ? number : String(value);
}

// An integer that a JavaScript number can't hold exactly. The host (frooky/runner/set_values.py) and the build of a
// standalone agent (setIntegers.js) send it as text.
export type LargeInteger = { $integer: string };

export function isLargeInteger(value: unknown): value is LargeInteger {
  return value !== null && typeof value === "object" && !Array.isArray(value) && typeof (value as LargeInteger).$integer === "string";
}

export function formatHashCode(hashCode: number): string {
  return (hashCode >>> 0).toString(16);
}

export function truncateString(text: string, limit: number): string {
  return textWithMark(cutText(text, limit));
}

export function cutText(text: string, limit: number): [text: string, hasMore: boolean] {
  if (text.length <= limit) return [text, false];
  const lastCode = text.charCodeAt(limit - 1);
  // Without half of a surrogate pair at the end, so the text stays valid UTF-16.
  return [text.slice(0, lastCode >= 0xd800 && lastCode <= 0xdbff ? limit - 1 : limit), true];
}

export function sleepMilliseconds(milliSeconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliSeconds));
}

export function previewValue(value: unknown, maxLength: number = 200): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > maxLength ? `${text.slice(0, maxLength)}... (${text.length} chars)` : text;
}

export function plural(count: number, noun: string, pluralNoun: string = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : pluralNoun}`;
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function fromSource(source?: string): string {
  return source ? ` (${source})` : "";
}
