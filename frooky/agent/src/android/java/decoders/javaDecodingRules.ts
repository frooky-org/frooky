import { readBytesLimited } from "../../../shared/bytes";
import { ObjectId } from "../../../shared/decoders/decodedValue";
import type { DecoderArgValues } from "../../../shared/decoders/decoderArgs";
import { sliceBounds } from "../../../shared/decoders/decoderArgs";
import type { TypeEntry } from "../../../shared/decoders/decoderTypes";
import { isPrimitiveTypeName, PRIMITIVE_NAMES } from "../../../shared/inputParsing/inputJavaNames";
import { decodePrimitiveArray, wrapPrimitiveArray } from "../javaBridgeWorkarounds";
import { arrayLength, JAVA_STRING, RuntimeClassName, visitArray } from "../jni";
import { hasOwnText } from "./helpers/javaAppCode";
import { BOXED, handleOf, javaIdentityHashCode, numberEntry, objectHandle, toText } from "./helpers/javaValues";

export const isArray = (type: string) => type.startsWith("[");
export const isPrimitive = (type: string) => isPrimitiveTypeName(type) || type === "void";
export const hasFixedType = (type: string) => isPrimitive(type) || type === JAVA_STRING || isArray(type);
export const isObject = (type: string) => !hasFixedType(type) && !(type in BOXED);

// `[I` holds int, `[[I` arrays of int and `[Ljava.lang.String;` java.lang.String.
const elementTypeOf = (array: string) => PRIMITIVE_NAMES[array.slice(1)] ?? (array[1] === "[" ? array.slice(1) : array.slice(2, -1));

function arrayRule(type: string): TypeEntry<any> {
  const element = elementTypeOf(type);
  const asArray = (value: any) => (value instanceof NativePointer ? wrapPrimitiveArray(value, type) : value);
  const identity = (value: any) => new ObjectId(type, javaIdentityHashCode(value));
  const elementType = hasFixedType(element) ? element : undefined;
  if (!isPrimitiveTypeName(element)) return { decoder: "elements", elementType, list: elementsOfType(element), identity };
  if (element === "byte") {
    const bytes: TypeEntry<any>["bytes"] = (value, limit, slice) => {
      const array = asArray(value);
      const { start, end } = sliceBounds(slice, array.length);
      return readBytesLimited(array, limit, start, end);
    };
    return { decoder: "bytes", bytes, identity };
  }

  const read = (value: any, limit: number, slice?: DecoderArgValues): [elements: unknown[], hasMore: boolean] => {
    const array = asArray(value);
    const { start, end } = sliceBounds(slice, array.length);
    const count = Math.min(end - start, limit);
    return [decodePrimitiveArray(array, element, count, start), end - start > count];
  };
  const list: TypeEntry<any>["list"] = (value, limit, visit, slice) => {
    const [elements, hasMore] = read(value, limit, slice);
    for (const item of elements) visit(item, element);
    return hasMore;
  };
  const text: TypeEntry<any>["text"] = (value, limit, slice) => {
    const [characters, hasMore] = read(value, limit, slice);
    return characters.join("") + (hasMore ? "..." : "");
  };
  return element === "char" ? { decoder: "string", text, elementType, list, identity } : { decoder: "elements", elementType, list, identity };
}

function elementsOfType(type: string): TypeEntry<any>["list"] {
  return (value, limit, visit, slice) => {
    // The bridge passes an array of a class that it knows as a JavaScript array.
    const reference = value instanceof NativePointer ? value : objectHandle(value);
    const { start, end } = sliceBounds(slice, reference ? arrayLength(reference) : value.length);
    const count = Math.min(end - start, limit);
    if (reference) visitArray(reference, start, count, (element) => visit(element, type));
    else for (const element of value.slice(start, start + count)) visit(element, type);
    return end - start > count;
  };
}

// Object.toString() would call the hashCode() of the app.
const classAndHashCode = (value: any) => `${new RuntimeClassName().of(handleOf(value))}@${javaIdentityHashCode(value)}`;

// How a value is shown whose type has no entry in javaRegistry.ts: a primitive as a number, an array by its elements, and an
// object by the toString() of its class, if it has one, or by its fields.
export function ruleFor(type: string): TypeEntry<any> {
  if (isPrimitive(type)) return numberEntry(type);
  if (isArray(type)) return arrayRule(type);
  if (!isObject(type)) return {};
  return {
    decoder: hasOwnText(type) ? "string" : "fields",
    text: toText,
    reference: classAndHashCode,
    identity: (value) => new ObjectId(type, javaIdentityHashCode(value)),
  };
}
