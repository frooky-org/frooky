import type { TypeEntry } from "../../../../shared/decoders/decoderTypes";
import { finiteOrText } from "../../../../shared/native/decoders/helpers/nativeMemory";
import { exactInteger } from "../../../../shared/utils";
import type { ImportedCKind } from "../../../native/decoders/helpers/importedCTypes";
import { importedCKindOf } from "../../../native/decoders/helpers/importedCTypes";
import { unwrapCGFloat } from "../../swiftBridgeWorkarounds";

const INTEGER_SIZES: Record<string, number> = {
  "Swift.Int": 8,
  "Swift.Int64": 8,
  "Swift.UInt": 8,
  "Swift.UInt64": 8,
  "Swift.Int32": 4,
  "Swift.UInt32": 4,
  "Swift.Int16": 2,
  "Swift.UInt16": 2,
  "Swift.Int8": 1,
  "Swift.UInt8": 1,
};

const FLOAT_SIZES: Record<string, number> = {
  "Swift.Float": 4,
  "Swift.Double": 8,
  "CoreGraphics.CGFloat": 8,
  "CoreFoundation.CGFloat": 8,
  "Foundation.CGFloat": 8,
};

// Of the C enums, option sets and typed constants.
const C_TYPES: Record<Exclude<ImportedCKind, "object">, string> = {
  int8: "Swift.Int8",
  uint8: "Swift.UInt8",
  int16: "Swift.Int16",
  uint16: "Swift.UInt16",
  int32: "Swift.Int32",
  uint32: "Swift.UInt32",
  int64: "Swift.Int64",
  uint64: "Swift.UInt64",
  float: "Swift.Float",
  double: "Swift.Double",
};

const asText = (value: unknown): string => String(value);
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

// Undefined for a type that is no number.
export function numberEntry(type: string): TypeEntry<unknown> | undefined {
  const cKind = importedCKindOf(type);
  if (cKind) return cKind === "object" ? undefined : numberEntry(C_TYPES[cKind]);
  if (type === "Swift.Bool") return { decoder: "number", number: (value) => value, text: asText, bits: (value) => uint64(Number(value)) };
  if (type === "Swift.Int128" || type === "Swift.UInt128") return { decoder: "number", number: exact, text: asText };
  const size = INTEGER_SIZES[type];
  if (size) return { decoder: "number", number: size === 8 ? exact : (value) => value, text: asText, bits: (value) => bitsOfInteger(value, size) };
  const floatSize = FLOAT_SIZES[type];
  if (!floatSize) return undefined;
  return {
    decoder: "number",
    number: (value) => finiteOrText(unwrapCGFloat(value)),
    text: (value) => asText(finiteOrText(unwrapCGFloat(value))),
    bits: (value) => bitsOfFloat(unwrapCGFloat(value), floatSize),
  };
}
