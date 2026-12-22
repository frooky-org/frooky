import type { ImportedCKind } from "../../importedCTypes";
import { importedCKindOf } from "../../importedCTypes";
import { valueFieldsOf } from "./swiftBridging";
import { isDynamicSwiftType, memberTypesOf, runtimeBaseType } from "./swiftValueTypes";

const PRIMITIVE_INT_INFO: Record<string, { size: number; signed: boolean }> = {
  "Swift.Int": { size: 8, signed: true },
  "Swift.Int64": { size: 8, signed: true },
  "Swift.UInt": { size: 8, signed: false },
  "Swift.UInt64": { size: 8, signed: false },
  "Swift.Int32": { size: 4, signed: true },
  "Swift.UInt32": { size: 4, signed: false },
  "Swift.Int16": { size: 2, signed: true },
  "Swift.UInt16": { size: 2, signed: false },
  "Swift.Int8": { size: 1, signed: true },
  "Swift.UInt8": { size: 1, signed: false },
};

const PRIMITIVE_FLOAT_SIZES: Record<string, number> = {
  "Swift.Float": 4,
  "Swift.Double": 8,
  "CoreGraphics.CGFloat": 8,
  "CoreFoundation.CGFloat": 8,
  "Foundation.CGFloat": 8,
};

const C_KIND_INT_INFO: Partial<Record<ImportedCKind, { size: number; signed: boolean }>> = {
  int8: { size: 1, signed: true },
  uint8: { size: 1, signed: false },
  int16: { size: 2, signed: true },
  uint16: { size: 2, signed: false },
  int32: { size: 4, signed: true },
  uint32: { size: 4, signed: false },
  int64: { size: 8, signed: true },
  uint64: { size: 8, signed: false },
};

const C_KIND_FLOAT_SIZES: Partial<Record<ImportedCKind, number>> = {
  float: 4,
  double: 8,
};

export function extractSingleNumberField(raw: unknown, fieldName: string): number | undefined {
  const source = valueFieldsOf(raw);
  if (typeof source === "number") return source;
  if (source && typeof source === "object" && fieldName in source) {
    const val = (source as Record<string, unknown>)[fieldName];
    if (typeof val === "number") return val;
  }
  return undefined;
}

export function unsignedBitsOfNumber(raw: unknown, size: number, isFloat = false): UInt64 | undefined {
  const value = valueFieldsOf(raw);
  const scratch = Memory.alloc(8);
  if (isFloat) {
    const num = extractSingleNumberField(value, "native") ?? (typeof value === "number" ? value : undefined);
    if (num === undefined) return undefined;
    if (size === 4) {
      scratch.writeFloat(num);
      return uint64(scratch.readU32());
    }
    scratch.writeDouble(num);
    return scratch.readU64();
  }
  if (value instanceof UInt64) return value;
  if (value instanceof Int64) {
    scratch.writeS64(value);
    return size === 1
      ? uint64(scratch.readU8())
      : size === 2
        ? uint64(scratch.readU16())
        : size === 4
          ? uint64(scratch.readU32())
          : scratch.readU64();
  }
  if (typeof value === "number") {
    if (size === 1) {
      if (value < 0) scratch.writeS8(value);
      else scratch.writeU8(value);
      return uint64(scratch.readU8());
    }
    if (size === 2) {
      if (value < 0) scratch.writeS16(value);
      else scratch.writeU16(value);
      return uint64(scratch.readU16());
    }
    if (size === 4) {
      if (value < 0) scratch.writeS32(value);
      else scratch.writeU32(value);
      return uint64(scratch.readU32());
    }
    if (value < 0) scratch.writeS64(value);
    else scratch.writeU64(value);
    return scratch.readU64();
  }
  return undefined;
}

export function integerInfoOf(baseType: string): { size: number; signed: boolean } | undefined {
  const prim = PRIMITIVE_INT_INFO[baseType];
  if (prim) return prim;
  const cKind = importedCKindOf(baseType);
  return cKind ? C_KIND_INT_INFO[cKind] : undefined;
}

// A struct around one integer, as an `OptionSet` is, e.g. `JSONEncoder.OutputFormatting`.
export function rawValueTypeOf(baseType: string): string | undefined {
  const members = memberTypesOf(baseType);
  const rawValueType = members?.size === 1 ? members.get("rawValue") : undefined;
  return rawValueType !== undefined && integerInfoOf(rawValueType) ? rawValueType : undefined;
}

export function integerInfoForValue(raw: unknown, baseType: string): { size: number; signed: boolean } | undefined {
  const effective = runtimeBaseType(raw, baseType);
  const known = integerInfoOf(effective);
  if (known) return known;
  if (!isDynamicSwiftType(effective)) return undefined;
  const inner = valueFieldsOf(raw);
  if (inner instanceof Int64) return { size: 8, signed: true };
  if (inner instanceof UInt64) return { size: 8, signed: false };
  if (typeof inner === "number" && Number.isInteger(inner)) {
    const fits32 = inner >= -0x80000000 && inner <= 0xffffffff;
    return { size: fits32 ? 4 : 8, signed: inner < 0 };
  }
  return undefined;
}

export function floatSizeOf(baseType: string): number | undefined {
  const prim = PRIMITIVE_FLOAT_SIZES[baseType];
  if (prim) return prim;
  const cKind = importedCKindOf(baseType);
  return cKind ? C_KIND_FLOAT_SIZES[cKind] : undefined;
}

export function floatSizeForValue(raw: unknown, baseType: string): number | undefined {
  const effective = runtimeBaseType(raw, baseType);
  const known = floatSizeOf(effective);
  if (known) return known;
  if (!isDynamicSwiftType(effective)) return undefined;
  const inner = valueFieldsOf(raw);
  return typeof inner === "number" && !Number.isInteger(inner) ? 8 : undefined;
}

export function readIntegerForConstants(raw: unknown, baseType: string): { value: number | string; bits: UInt64 } | undefined {
  const info = integerInfoForValue(raw, baseType);
  const inner = valueFieldsOf(raw);
  if (!info) {
    if (typeof inner !== "object" || inner === null || Object.keys(inner).join() !== "rawValue") return undefined;
    const type = runtimeBaseType(raw, baseType);
    return readIntegerForConstants((inner as { rawValue: unknown }).rawValue, rawValueTypeOf(type) ?? type);
  }
  const bits = unsignedBitsOfNumber(inner, info.size);
  if (!bits) return undefined;
  if (inner instanceof Int64 || inner instanceof UInt64) {
    return { value: info.size < 8 ? inner.toNumber() : inner.toString(), bits };
  }
  if (typeof inner === "number") {
    return { value: info.size === 8 ? String(inner) : inner, bits };
  }
  return undefined;
}
