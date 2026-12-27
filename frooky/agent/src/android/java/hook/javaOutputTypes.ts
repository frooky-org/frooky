import type { DecodedValue } from "../../../shared/decoders/framework/decodedValue";
import { namesClass, ObjectId, TypedValue } from "../../../shared/decoders/framework/decodedValue";
import { toJavaTypeName } from "../../../shared/input/inputJavaNames";
import { addEntry } from "../../../shared/utils";

function withJavaTypes(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withJavaTypes);
  if (value instanceof TypedValue) return toJavaOutput(value);
  if (value instanceof ObjectId)
    return new ObjectId(value.namesClass ? toJavaTypeName(String(value.value)) : withJavaTypes(value.value), value.objectId);
  // Other objects, e.g. UInt64, serialize themselves.
  if (typeof value !== "object" || value === null || Object.getPrototypeOf(value) !== Object.prototype) return value;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) addEntry(result, key, withJavaTypes(entry));
  return result;
}

export function toJavaOutput(decoded: DecodedValue): DecodedValue {
  return {
    ...decoded,
    type: toJavaTypeName(decoded.type),
    ...("originalValue" in decoded && { originalValue: withJavaTypes(decoded.originalValue) }),
    value: namesClass(decoded) ? toJavaTypeName(String(decoded.value)) : withJavaTypes(decoded.value),
  };
}
