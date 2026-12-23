import type { TypeEntry } from "../../../shared/decoders/decoderTypes";
import { truncateString } from "../../../shared/utils";
import { objcMessages } from "../objcBridgeWorkarounds";

// How the objects of a class are read, for its entry in objcRegistry.ts.

type Read<TName extends "list" | "map" | "text" | "bytes"> = NonNullable<TypeEntry<NativePointer>[TName]>;

const NS_UTF8_STRING_ENCODING = 4;

export const stringText = (string: NativePointer, limit: number = Infinity): string => {
  const isCut = Number(objcMessages.length(string)) > limit;
  const shown = isCut ? objcMessages.substringToIndex(string, limit + 1) : string;
  return truncateString(String(objcMessages.utf8String(shown).readUtf8String()), limit);
};

export const dataBytes: Read<"bytes"> = (data, limit) => {
  const length = Number(objcMessages.length(data));
  const count = Math.min(length, limit);
  const raw = count > 0 ? objcMessages.bytes(data).readByteArray(count) : null;
  return [raw === null ? new Uint8Array(0) : new Uint8Array(raw), length > count];
};

export const utf8Bytes: Read<"bytes"> = (string, limit) => {
  // A UTF-16 code unit encodes to at least one UTF-8 byte, so `limit` code units bound the byte count.
  const isCut = Number(objcMessages.length(string)) > limit;
  // Lossy conversion turns lone surrogates into `?` instead of returning nil.
  const utf8 = objcMessages.dataUsingEncoding(isCut ? objcMessages.substringToIndex(string, limit) : string, NS_UTF8_STRING_ENCODING, 1);
  const [bytes, hasMore] = dataBytes(utf8, limit);
  return [bytes, isCut || hasMore];
};

export const description: Read<"text"> = (object, limit) => {
  const text = objcMessages.description(object);
  return text.isNull() ? null : stringText(text, limit);
};

export const absoluteString: Read<"text"> = (url, limit) => {
  const text = objcMessages.absoluteString(url);
  return text.isNull() ? null : stringText(text, limit);
};

// Seconds between 1970 and 2001, where the time of a date starts.
const REFERENCE_DATE = 978_307_200;

export function isoTimeOf(seconds: number): string {
  const date = new Date((seconds + REFERENCE_DATE) * 1000);
  return Number.isNaN(date.getTime()) ? String(seconds) : date.toISOString();
}

export const isoTime: Read<"text"> = (date) => isoTimeOf(objcMessages.timeIntervalSinceReferenceDate(date));

export const booleanOf = (number: NativePointer): boolean => Boolean(objcMessages.boolValue(number));
const typeOfNumber = (number: NativePointer): string => objcMessages.objCType(number).readUtf8String() ?? "?";

export function numberOf(number: NativePointer): boolean | number | string {
  const type = typeOfNumber(number);
  if (type === "B") return booleanOf(number);
  if (type === "f" || type === "d") {
    const value = objcMessages.doubleValue(number);
    return Number.isFinite(value) ? value : stringText(objcMessages.stringValue(number));
  }
  if ("cCsSiI".includes(type)) return Number(objcMessages.longLongValue(number));
  if ("qlQL".includes(type)) {
    const raw = type === "q" || type === "l" ? objcMessages.longLongValue(number) : objcMessages.unsignedLongLongValue(number);
    const value = raw.toNumber();
    // Keep 64-bit integers beyond 2^53 as decimal strings to avoid precision loss.
    return Number.isSafeInteger(value) ? value : raw.toString();
  }
  const text = stringText(objcMessages.stringValue(number));
  const value = Number(text);
  return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)) ? value : text;
}

const INTEGER_MASKS: Record<string, number> = { c: 0xff, C: 0xff, B: 0xff, s: 0xffff, S: 0xffff, i: 0xffffffff, I: 0xffffffff };

export function bitsOfNumber(number: NativePointer): UInt64 {
  const type = typeOfNumber(number);
  if (type === "f") return uint64(Memory.alloc(4).writeFloat(objcMessages.doubleValue(number)).readU32());
  if (type === "d") return Memory.alloc(8).writeDouble(objcMessages.doubleValue(number)).readU64();
  const bits = objcMessages.unsignedLongLongValue(number);
  return type in INTEGER_MASKS ? bits.and(INTEGER_MASKS[type]) : bits;
}

export const elementsByIndex: Read<"list"> = (array, limit, visit) => {
  const count = Number(objcMessages.count(array));
  for (let i = 0; i < Math.min(count, limit); i++) visit(objcMessages.objectAtIndex(array, i));
  return count > limit;
};

function visitNext(enumerator: NativePointer, limit: number, visit: (object: NativePointer) => void): void {
  for (let i = 0; i < limit; i++) {
    const object = objcMessages.nextObject(enumerator);
    if (object.isNull()) return;
    visit(object);
  }
}

export const elementsOfSet: Read<"list"> = (set, limit, visit) => {
  const count = Number(objcMessages.count(set));
  visitNext(objcMessages.objectEnumerator(set), Math.min(count, limit), (element) => visit(element));
  return count > limit;
};

export const entries: Read<"map"> = (dictionary, limit, visit) => {
  const count = Number(objcMessages.count(dictionary));
  visitNext(objcMessages.keyEnumerator(dictionary), Math.min(count, limit), (key) => visit(key, objcMessages.objectForKey(dictionary, key)));
  return count > limit;
};
