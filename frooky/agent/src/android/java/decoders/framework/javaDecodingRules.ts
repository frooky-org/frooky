import { ObjectId } from "../../../../shared/decoders/framework/decodedValue";
import type { SliceCounts } from "../../../../shared/decoders/framework/decoderArgs";
import { sliceBounds } from "../../../../shared/decoders/framework/decoderArgs";
import type { TypeRule } from "../../../../shared/decoders/framework/decoderTypes";
import { isPrimitiveTypeName, PRIMITIVE_NAMES } from "../../../../shared/input/inputJavaNames";
import { logTypeName } from "../../../../shared/logTypeName";
import { cutText } from "../../../../shared/utils";
import { arrayLength, JAVA_STRING, readByteArray, readPrimitiveArray, RuntimeClassName, visitArray } from "../../jni";
import { hasOwnText } from "../helpers/javaAppCode";
import { BOXED, handleOf, javaIdentityHashCode, numberReaders, objectHandle, TO_JSON, toText } from "../helpers/javaValues";

export const isArray = (type: string) => type.startsWith("[");
const isPrimitive = (type: string) => isPrimitiveTypeName(type) || type === "void";
export const hasFixedType = (type: string) => isPrimitive(type) || type === JAVA_STRING || isArray(type);
export const isObject = (type: string) => !hasFixedType(type) && !(type in BOXED);

// `[I` holds int, `[[I` arrays of int and `[Ljava.lang.String;` java.lang.String.
const elementTypeOf = (array: string) => PRIMITIVE_NAMES[array.slice(1)] ?? (array[1] === "[" ? array.slice(1) : array.slice(2, -1));

const classOf = new RuntimeClassName();

// As the toString() of java.lang.Object, which would call the hashCode() of the app. Like the types of the event, but already here, as it
// can also be the key of a map.
function identity(value: any): ObjectId {
  const id = javaIdentityHashCode(value);
  return new ObjectId(`${logTypeName(classOf.of(handleOf(value)))}@${id}`, id);
}

function arrayRule(type: string): TypeRule<any> {
  const element = elementTypeOf(type);
  const elementType = hasFixedType(element) ? element : undefined;
  if (!isPrimitiveTypeName(element)) return { decoder: "elements", elementType, list: elementsOfType(element), identity };
  if (element === "byte") return { decoder: "bytes", bytes: (value, limit, slice) => readByteArray(handleOf(value), limit, slice), identity };

  const read = (value: any, limit: number, slice?: SliceCounts) => readPrimitiveArray(handleOf(value), element, limit, slice);
  const list: TypeRule<any>["list"] = (value, limit, visit, slice) => {
    const [elements, hasMore] = read(value, limit, slice);
    for (const item of elements) visit(item, element);
    return hasMore;
  };
  const toJson = TO_JSON[element];
  const numbers: TypeRule<any>["numbers"] = (value, limit, slice) => {
    const [elements, hasMore] = read(value, limit, slice);
    return [toJson ? elements.map(toJson) : elements, hasMore];
  };
  const text: TypeRule<any>["text"] = (value, limit, slice) => cutText(read(value, limit + 1, slice)[0].join(""), limit);
  return { ...(element === "char" ? { decoder: "string", isText: true, text } : { decoder: "elements" }), elementType, list, numbers, identity };
}

function elementsOfType(type: string): TypeRule<any>["list"] {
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

// How a value is decoded and read whose type frooky doesn't know by name: a primitive as a number, an array by its elements, and an
// object by the toString() of its class, if it has one, or by its class and id.
export function ruleFor(type: string): TypeRule<any> {
  if (isPrimitive(type)) return { decoder: "primitive", ...numberReaders(type) };
  if (isArray(type)) return arrayRule(type);
  if (!isObject(type)) return {};
  return {
    decoder: hasOwnText(type) ? "string" : "reference",
    text: toText,
    classAndId: (value) => String(identity(value).value),
    identity,
  };
}
