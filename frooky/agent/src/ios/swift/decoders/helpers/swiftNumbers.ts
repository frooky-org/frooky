import type { TypeRule } from "../../../../shared/decoders/framework/decoderTypes";
import type { FridaFundamentalType } from "../../../../shared/native/decoders/helpers/nativeFridaType";
import { FUNDAMENTAL_TYPE_SIZES } from "../../../../shared/native/decoders/helpers/nativeFridaType";
import { finiteOrText } from "../../../../shared/native/decoders/helpers/nativeMemory";
import { exactInteger } from "../../../../shared/utils";
import { importedCKindOf } from "../../../native/decoders/helpers/importedCTypes";
import { unwrapCGFloat } from "../../swiftBridgeWorkarounds";

const C_TYPES: Record<string, FridaFundamentalType> = {
  "Swift.Bool": "bool",
  "Swift.Int": "int64",
  "Swift.Int64": "int64",
  "Swift.UInt": "uint64",
  "Swift.UInt64": "uint64",
  "Swift.Int32": "int32",
  "Swift.UInt32": "uint32",
  "Swift.Int16": "int16",
  "Swift.UInt16": "uint16",
  "Swift.Int8": "int8",
  "Swift.UInt8": "uint8",
  "Swift.Float": "float",
  "Swift.Double": "double",
  "CoreGraphics.CGFloat": "double",
  "CoreFoundation.CGFloat": "double",
  "Foundation.CGFloat": "double",
};

const asText = (value: unknown): [text: string, hasMore: boolean] => [String(value), false];
const exact = (value: unknown): number | string => exactInteger(value as number | bigint | Int64 | UInt64);

function bitsOfInteger(value: unknown, size: number): UInt64 {
  const memory = Memory.alloc(8);
  if (value instanceof UInt64) memory.writeU64(value);
  else memory.writeS64(value as number | Int64);
  if (size === 8) return memory.readU64();
  return uint64(size === 1 ? memory.readU8() : size === 2 ? memory.readU16() : memory.readU32());
}

function bitsOfFloat(value: number, size: number): UInt64 {
  const memory = Memory.alloc(8);
  return size === 4 ? uint64(memory.writeFloat(value).readU32()) : memory.writeDouble(value).readU64();
}

// The number of C that is the same in memory, also of a C enum, option set or typed constant.
export function cTypeOfNumber(type: string): FridaFundamentalType | undefined {
  const cKind = importedCKindOf(type);
  return cKind === "object" ? undefined : (cKind ?? C_TYPES[type]);
}

// Undefined for a type that is no number.
export function numberRule(type: string): TypeRule<unknown> | undefined {
  if (type === "Swift.Int128" || type === "Swift.UInt128") return { decoder: "primitive", number: exact, text: asText, bitCount: 128 };
  const cType = cTypeOfNumber(type);
  if (!cType) return undefined;
  if (cType === "bool") return { decoder: "primitive", number: (value) => value, text: asText, bits: (value) => uint64(Number(value)), bitCount: 8 };
  const size = FUNDAMENTAL_TYPE_SIZES[cType];
  if (cType !== "float" && cType !== "double") {
    return {
      decoder: "primitive",
      number: size === 8 ? exact : (value) => value,
      text: asText,
      bits: (value) => bitsOfInteger(value, size),
      bitCount: size * 8,
    };
  }
  return {
    decoder: "primitive",
    number: (value) => finiteOrText(unwrapCGFloat(value)),
    text: (value) => asText(finiteOrText(unwrapCGFloat(value))),
    bits: (value) => bitsOfFloat(unwrapCGFloat(value), size),
  };
}
