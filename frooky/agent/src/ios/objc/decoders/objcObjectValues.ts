import { truncateString } from "../../../shared/utils";
import { objcMessages } from "../objcMessages";
import { classInfo, className } from "./objcClassInfo";

const NS_UTF8_STRING_ENCODING = 4;

export function nsStringValue(nsString: NativePointer, maxLength: number = Infinity): string {
  const isCut = Number(objcMessages.length(nsString)) > maxLength;
  const shown = isCut ? objcMessages.substringToIndex(nsString, maxLength + 1) : nsString;
  return truncateString(String(objcMessages.utf8String(shown).readUtf8String()), maxLength);
}

export function nsDataBytes(nsData: NativePointer, maxLength: number): [bytes: Uint8Array, truncated: boolean] {
  const length = Number(objcMessages.length(nsData));
  const readLength = Math.min(length, maxLength);
  const raw = readLength > 0 ? objcMessages.bytes(nsData).readByteArray(readLength) : null;
  return [raw === null ? new Uint8Array(0) : new Uint8Array(raw), length > readLength];
}

export function description(handle: NativePointer, maxLength: number): string {
  const text = objcMessages.description(handle);
  return text.isNull() ? truncateString(className(handle), maxLength) : nsStringValue(text, maxLength);
}

export function numberValue(number: NativePointer, isBoolean: boolean): boolean | number | string {
  if (isBoolean) return Boolean(objcMessages.boolValue(number));
  const enc = objcMessages.objCType(number).readUtf8String() ?? "?";
  if (enc === "B") return Boolean(objcMessages.boolValue(number));
  if (enc === "f" || enc === "d") {
    const value = objcMessages.doubleValue(number);
    return Number.isFinite(value) ? value : nsStringValue(objcMessages.stringValue(number));
  }
  if ("cCsSiI".includes(enc)) return Number(objcMessages.longLongValue(number));
  if ("qlQL".includes(enc)) {
    const raw = enc === "q" || enc === "l" ? objcMessages.longLongValue(number) : objcMessages.unsignedLongLongValue(number);
    const value = raw.toNumber();
    // Keep 64-bit integers beyond 2^53 as decimal strings to avoid precision loss.
    return Number.isSafeInteger(value) ? value : raw.toString();
  }
  const text = nsStringValue(objcMessages.stringValue(number));
  const value = Number(text);
  return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)) ? value : text;
}

export function objectBytes(object: NativePointer, limit: number): [bytes: Uint8Array, truncated: boolean] {
  const family = classInfo(object)?.family;
  if (family === "data") return nsDataBytes(object, limit);
  const text = family === "string" ? object : objcMessages.description(object);
  if (text.isNull()) return [new Uint8Array(0), false];
  // A UTF-16 code unit encodes to at least one UTF-8 byte, so `limit` code units bound the byte count.
  const cut = Number(objcMessages.length(text)) > limit;
  // Lossy conversion turns lone surrogates into `?` instead of returning nil.
  const utf8 = objcMessages.dataUsingEncoding(cut ? objcMessages.substringToIndex(text, limit) : text, NS_UTF8_STRING_ENCODING, 1);
  const [bytes, truncated] = nsDataBytes(utf8, limit);
  return [bytes, cut || truncated];
}
