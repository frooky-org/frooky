import { formatBytes, utf8EncodeLimited } from "../../../shared/bytes";
import type { ByteFormat } from "../../../shared/frookySettings";
import { unwrapSwiftCharacter } from "../swiftBridgeWorkarounds";
import { isSwiftBridgeObject, valueFieldsOf } from "./swiftBridging";
import { SwiftData } from "./swiftMemoryReaders";
import { isDynamicSwiftType, stripOptionalLayers } from "./swiftValueTypes";

function isCharacterSnapshot(value: unknown): boolean {
  if (value === null || typeof value !== "object" || isSwiftBridgeObject(value) || value instanceof NativePointer || Array.isArray(value)) {
    return false;
  }
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === "_str" && typeof (value as Record<string, unknown>)._str === "string";
}

export function dataOf(value: unknown): SwiftData | undefined {
  if (value instanceof SwiftData) return value;
  const isData = isSwiftBridgeObject(value) && value.$kind === "value" && stripOptionalLayers(value.$type.name) === "Foundation.Data";
  return isData ? new SwiftData(value.$handle) : undefined;
}

export function extractSwiftText(raw: unknown, baseType: string): string | undefined {
  const effectiveType = isSwiftBridgeObject(raw) ? raw.$type.name : baseType;
  if (effectiveType === "Swift.Character" || baseType === "Swift.Character" || (isDynamicSwiftType(baseType) && isCharacterSnapshot(raw))) {
    return unwrapSwiftCharacter(raw);
  }
  const source = valueFieldsOf(raw);
  return typeof source === "string" ? source : undefined;
}

export function decodeData(data: SwiftData, maxLength: number, byteFormat: ByteFormat): string {
  const [bytes, truncated] = data.bytes(maxLength);
  return formatBytes(bytes, byteFormat, truncated);
}

export function readDataOrStringBytes(unwrapped: unknown, baseType: string, limit: number): [bytes: Uint8Array, truncated: boolean] | undefined {
  const text = extractSwiftText(unwrapped, baseType);
  if (text !== undefined) {
    return utf8EncodeLimited(text, limit);
  }
  return dataOf(unwrapped)?.bytes(limit);
}
