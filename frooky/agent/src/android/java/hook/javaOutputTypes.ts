import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { TypedValue } from "../../../shared/decoders/decodedValue";
import { toJavaTypeName } from "../../../shared/inputParsing/inputJavaNames";
import { addEntry } from "../../../shared/utils";

function withJavaTypes(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withJavaTypes);
  if (value instanceof TypedValue) return toJavaOutput(value);
  // Other objects, e.g. UInt64, serialize themselves.
  if (typeof value !== "object" || value === null || Object.getPrototypeOf(value) !== Object.prototype) return value;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) addEntry(result, key, withJavaTypes(entry));
  return result;
}

export function toJavaOutput(decoded: DecodedValue): DecodedValue {
  // The value of `decoder: hashCode` is the object's class.
  const isClass = decoded.hashCode !== undefined && typeof decoded.value === "string";
  return {
    ...decoded,
    type: toJavaTypeName(decoded.type),
    ...("originalValue" in decoded && { originalValue: withJavaTypes(decoded.originalValue) }),
    value: isClass ? toJavaTypeName(decoded.value) : withJavaTypes(decoded.value),
  };
}
