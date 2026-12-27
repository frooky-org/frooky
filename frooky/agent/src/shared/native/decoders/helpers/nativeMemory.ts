import { stringOfCharCodes } from "../../../bytes";
import { exactInteger } from "../../../utils";
import type { FridaFundamentalType } from "./nativeFridaType";
import { FUNDAMENTAL_TYPE_SIZES, plainCharType } from "./nativeFridaType";

type ReadBytes = [bytes: Uint8Array, hasMore: boolean];

const signed64 = (address: NativePointer) => exactInteger(address.readS64());
const unsigned64 = (address: NativePointer) => exactInteger(address.readU64());
const signed8 = (address: NativePointer) => address.readS8();
const unsigned8 = (address: NativePointer) => address.readU8();
const signed32 = (address: NativePointer) => address.readS32();
const unsigned32 = (address: NativePointer) => address.readU32();

// JSON has no number for these. As text, as C and Swift write them: `nan`, `inf` and `-inf`.
export function finiteOrText(value: number): number | string {
  if (Number.isFinite(value)) return value;
  return Number.isNaN(value) ? "nan" : value > 0 ? "inf" : "-inf";
}

const NUMBERS: Record<FridaFundamentalType, (address: NativePointer) => number | string | boolean | null> = {
  void: () => null,
  bool: (address) => address.readU8() !== 0,
  char: plainCharType() === "char" ? signed8 : unsigned8,
  ...{ int8: signed8, uchar: unsigned8, uint8: unsigned8 },
  ...{ int16: (address) => address.readS16(), uint16: (address) => address.readU16() },
  ...{ int: signed32, int32: signed32, uint: unsigned32, uint32: unsigned32 },
  ...{ long: signed64, ssize_t: signed64, int64: signed64, ulong: unsigned64, size_t: unsigned64, uint64: unsigned64 },
  ...{ float: (address) => finiteOrText(address.readFloat()), double: (address) => finiteOrText(address.readDouble()) },
};

const allOf =
  <T>(Elements: new (bytes: ArrayBuffer) => Iterable<T>, shown?: (value: T) => unknown) =>
  (bytes: ArrayBuffer): unknown[] =>
    shown ? Array.from(new Elements(bytes), shown) : Array.from(new Elements(bytes));

const ARRAYS: Record<FridaFundamentalType, (bytes: ArrayBuffer) => unknown[]> = {
  void: () => [],
  bool: allOf(Uint8Array, (value) => value !== 0),
  char: allOf<number>(plainCharType() === "char" ? Int8Array : Uint8Array),
  ...{ int8: allOf(Int8Array), uchar: allOf(Uint8Array), uint8: allOf(Uint8Array) },
  ...{ int16: allOf(Int16Array), uint16: allOf(Uint16Array) },
  ...{ int: allOf(Int32Array), int32: allOf(Int32Array), uint: allOf(Uint32Array), uint32: allOf(Uint32Array) },
  ...{ long: allOf(BigInt64Array, exactInteger), ssize_t: allOf(BigInt64Array, exactInteger), int64: allOf(BigInt64Array, exactInteger) },
  ...{ ulong: allOf(BigUint64Array, exactInteger), size_t: allOf(BigUint64Array, exactInteger), uint64: allOf(BigUint64Array, exactInteger) },
  ...{ float: allOf(Float32Array, finiteOrText), double: allOf(Float64Array, finiteOrText) },
};

// The same as numberInRegister() for each of them, in a tenth of the time.
export function readNumbers(address: NativePointer, count: number, type: FridaFundamentalType): unknown[] {
  return count > 0 ? ARRAYS[type](address.readByteArray(count * FUNDAMENTAL_TYPE_SIZES[type])!) : [];
}

const register = Memory.alloc(8);

// A register can have anything in the bytes that a smaller type doesn't use.
export function numberInRegister(bits: NativePointer, type: FridaFundamentalType): number | string | boolean | null {
  if (type === "int") return bits.toInt32(); // Most are one, and this takes a fifth of the time.
  return NUMBERS[type](register.writePointer(bits));
}

export function bitsInRegister(bits: NativePointer, type: FridaFundamentalType): UInt64 {
  return uint64(readBits(register.writePointer(bits), FUNDAMENTAL_TYPE_SIZES[type]).toString());
}

// The value at an address as a register would hold it.
export function readBits(address: NativePointer, size: number): NativePointer {
  if (size === 8) return address.readPointer();
  return ptr(size === 4 ? address.readU32() : size === 2 ? address.readU16() : address.readU8());
}

export function readBytes(address: NativePointer, length: number, limit: number): ReadBytes {
  return [new Uint8Array(address.readByteArray(Math.min(length, limit)) ?? new ArrayBuffer(0)), length > limit];
}

type Units = { unitSize?: 1 | 2; count?: number };

// The bytes up to the first unit that is 0, at most `limit` units. Reads page by page, as the next one may not be readable.
export function readUpToZero(address: NativePointer, limit: number, { unitSize = 1, count = Infinity }: Units = {}): ReadBytes {
  const maxLength = Math.min(limit + 1, count) * unitSize;
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (length < maxLength) {
    const start = address.add(length);
    const restOfPage = Process.pageSize - start.and(Process.pageSize - 1).toUInt32();
    // A unit of 2 bytes at an odd address can span two pages.
    const chunkLength = Math.min(maxLength - length, restOfPage - (restOfPage % unitSize) || unitSize);
    let chunk: ArrayBuffer;
    try {
      chunk = start.readByteArray(chunkLength)!;
    } catch (e) {
      if (length === 0) throw e;
      break;
    }
    const zero = (unitSize === 1 ? new Uint8Array(chunk) : new Uint16Array(chunk)).indexOf(0);
    const used = zero === -1 ? chunkLength : zero * unitSize;
    chunks.push(new Uint8Array(chunk, 0, used));
    length += used;
    if (zero !== -1) break;
  }
  const bytes = joinBytes(chunks, length);
  const hasMore = length > limit * unitSize;
  return [hasMore ? bytes.subarray(0, limit * unitSize) : bytes, hasMore];
}

function joinBytes(chunks: Uint8Array[], length: number): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

const isHighSurrogate = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;

export function utf16Text(bytes: Uint8Array, hasMore: boolean): [text: string, hasMore: boolean] {
  const units = new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2);
  if (!hasMore) return [stringOfCharCodes(units), false];
  // An emoji has two units, of which the second one can be cut off.
  const end = units.length > 0 && isHighSurrogate(units[units.length - 1]) ? units.length - 1 : units.length;
  return [stringOfCharCodes(units.subarray(0, end)), true];
}
