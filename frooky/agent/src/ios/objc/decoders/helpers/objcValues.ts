import { stringOfCharCodes, textOfBytes, utf8EncodeLimited } from "../../../../shared/bytes";
import type { ValueReaders } from "../../../../shared/decoders/framework/valueConverter";
import { cutText, exactInteger } from "../../../../shared/utils";
import { objcMessages } from "../../objcBridgeWorkarounds";

// How the objects of a class are read, for the entries in objcRegistry.ts.

type Read<TName extends "list" | "map" | "text" | "bytes"> = NonNullable<ValueReaders<NativePointer>[TName]>;

const NS_UTF8_STRING_ENCODING = 4;
const NS_UTF16_LITTLE_ENDIAN_STRING_ENCODING = 0x94000100;

function utf16Text(string: NativePointer): string {
  const [bytes] = dataBytes(objcMessages.dataUsingEncoding(string, NS_UTF16_LITTLE_ENDIAN_STRING_ENCODING, 0), Infinity);
  return stringOfCharCodes(new Uint16Array(bytes.buffer));
}

export const stringText = (string: NativePointer): string => readString(string, Infinity)[0];

export const readString = (string: NativePointer, limit: number): [text: string, hasMore: boolean] => {
  const length = Number(objcMessages.length(string));
  const shown = length > limit ? objcMessages.substringToIndex(string, limit + 1) : string;
  const utf8 = objcMessages.utf8String(shown).readUtf8String();
  // Half of a surrogate pair, e.g. where the text was cut, has no UTF-8, and a C string ends at a NUL character.
  const isComplete = utf8 !== null && utf8.length === Math.min(length, limit + 1);
  return cutText(isComplete ? utf8 : utf16Text(shown), limit);
};

export const dataBytes: Read<"bytes"> = (data, limit) => {
  const length = Number(objcMessages.length(data));
  const count = Math.min(length, limit);
  const raw = count > 0 ? objcMessages.bytes(data).readByteArray(count) : null;
  return [raw === null ? new Uint8Array(0) : new Uint8Array(raw), length > count];
};

// Not its `-description`.
export const dataText: Read<"text"> = (data, limit) => textOfBytes(...dataBytes(data, limit));

export const utf8Bytes: Read<"bytes"> = (string, limit) => {
  // A UTF-16 code unit encodes to at least one UTF-8 byte, so `limit` code units bound the byte count.
  const isCut = Number(objcMessages.length(string)) > limit;
  const shown = isCut ? objcMessages.substringToIndex(string, limit) : string;
  const utf8 = objcMessages.dataUsingEncoding(shown, NS_UTF8_STRING_ENCODING, 0);
  const [bytes, hasMore] = utf8.isNull() ? utf8EncodeLimited(utf16Text(shown), limit) : dataBytes(utf8, limit);
  return [bytes, isCut || hasMore];
};

export const description: Read<"text"> = (object, limit) => {
  const text = objcMessages.description(object);
  return text.isNull() ? null : readString(text, limit);
};

export const absoluteString: Read<"text"> = (url, limit) => {
  const text = objcMessages.absoluteString(url);
  return text.isNull() ? null : readString(text, limit);
};

// Seconds between 1970 and 2001, where the time of a date starts.
const REFERENCE_DATE = 978_307_200;

export function isoTimeOf(seconds: number): string {
  const date = new Date(Math.round((seconds + REFERENCE_DATE) * 1000));
  return Number.isNaN(date.getTime()) ? String(seconds) : date.toISOString();
}

export const isoTime: Read<"text"> = (date) => [isoTimeOf(objcMessages.timeIntervalSinceReferenceDate(date)), false];

export const booleanOf = (number: NativePointer): boolean => Boolean(objcMessages.boolValue(number));
// Its `-description` is `1` or `0`.
export const booleanText: Read<"text"> = (number) => [String(booleanOf(number)), false];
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
    return exactInteger(raw);
  }
  const text = stringText(objcMessages.stringValue(number));
  const value = Number(text);
  return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)) ? value : text;
}

const BIT_COUNTS: Record<string, number> = { c: 8, C: 8, B: 8, s: 16, S: 16, i: 32, I: 32, l: 64, L: 64, q: 64, Q: 64 };

export const bitCountOfNumber = (number: NativePointer): number | undefined => BIT_COUNTS[typeOfNumber(number)];

export function bitsOfNumber(number: NativePointer): UInt64 {
  const type = typeOfNumber(number);
  if (type === "f") return uint64(Memory.alloc(4).writeFloat(objcMessages.doubleValue(number)).readU32());
  if (type === "d") return Memory.alloc(8).writeDouble(objcMessages.doubleValue(number)).readU64();
  const bits = objcMessages.unsignedLongLongValue(number);
  return BIT_COUNTS[type] < 64 ? bits.and(2 ** BIT_COUNTS[type] - 1) : bits;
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
