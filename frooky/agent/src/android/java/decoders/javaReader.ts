import type Java from "frida-java-bridge";
import { readBytesLimited, utf8EncodeLimited } from "../../../shared/bytes";
import { ObjectId } from "../../../shared/decoders/decodedValue";
import type { DecoderArgValues } from "../../../shared/decoders/decoderArgs";
import { sliceBounds } from "../../../shared/decoders/decoderArgs";
import type { Content, Member, ValueReader } from "../../../shared/decoders/valueReader";
import { OBJECT_LIMITS } from "../../../shared/decoders/valueReader";
import { isPrimitiveTypeName, PRIMITIVE_NAMES, toJavaTypeName, withoutPackage } from "../../../shared/inputParsing/inputJavaNames";
import { truncateString } from "../../../shared/utils";
import type { JniReturnType } from "../jni";
import {
  arrayLength,
  inLocalFrame,
  isInstanceOf,
  isSameObject,
  JAVA_OBJECT,
  JAVA_STRING,
  JavaMethod,
  readJavaString,
  RuntimeClassName,
  visitArray,
} from "../jni";
import { hasOwnText, runsAppCode, typeNames } from "./javaAppCode";
import { javaBits, javaFloatBits } from "./javaBits";
import { classConstants } from "./javaConstants";
import { javaFields, javaGetters } from "./javaMembers";
import { decodePrimitiveArray } from "./javaPrimitiveArrays";
import { CONTENTS, toText } from "./javaContents";
import { borrowAs, handleOf, javaIdentityHashCode, objectHandle, useClassOf, wrapPrimitiveArray } from "./javaValues";

type Boxed = { primitive: string; unbox: (value: any) => unknown };

function boxed(className: string, primitive: string, signature: string, jniType: JniReturnType, convert = (raw: any): unknown => raw): Boxed {
  const method = new JavaMethod<unknown>(className, `${primitive}Value`, `()${signature}`, jniType);
  return { primitive, unbox: (value) => convert(method.call(handleOf(value))) };
}

const BOXED: Record<string, Boxed> = {
  "java.lang.Boolean": boxed("java.lang.Boolean", "boolean", "Z", "uint8", (raw) => raw !== 0),
  "java.lang.Byte": boxed("java.lang.Byte", "byte", "B", "int8"),
  "java.lang.Character": boxed("java.lang.Character", "char", "C", "uint16", (raw) => String.fromCharCode(raw)),
  "java.lang.Short": boxed("java.lang.Short", "short", "S", "int16"),
  "java.lang.Integer": boxed("java.lang.Integer", "int", "I", "int32"),
  "java.lang.Long": boxed("java.lang.Long", "long", "J", "int64"),
  "java.lang.Float": boxed("java.lang.Float", "float", "F", "float"),
  "java.lang.Double": boxed("java.lang.Double", "double", "D", "double"),
};

const isArray = (type: string) => type.startsWith("[");
const isPrimitive = (type: string) => isPrimitiveTypeName(type) || type === "void";
const hasFixedType = (type: string) => isPrimitive(type) || type === JAVA_STRING || isArray(type);
const isObject = (type: string) => !hasFixedType(type) && !(type in BOXED);

function numberContent(type: string, read = (value: any): any => value): Content<any> {
  const bitsOf = type === "float" || type === "double" ? javaFloatBits : javaBits;
  return {
    shows: "number",
    number: type === "long" ? (value) => String(read(value)) : read,
    text: (value) => String(read(value)),
    ...(type !== "boolean" && { bits: (value) => bitsOf(read(value), type)! }),
  };
}

// `[I` holds int, `[[I` arrays of int and `[Ljava.lang.String;` java.lang.String.
const elementTypeOf = (array: string) => PRIMITIVE_NAMES[array.slice(1)] ?? (array[1] === "[" ? array.slice(1) : array.slice(2, -1));

function arrayContent(type: string): Content<any> {
  const element = elementTypeOf(type);
  const asArray = (value: any) => (value instanceof NativePointer ? wrapPrimitiveArray(value, type) : value);
  const identity = (value: any) => new ObjectId(type, javaIdentityHashCode(value));
  const elementType = hasFixedType(element) ? element : undefined;
  if (!isPrimitiveTypeName(element)) return { shows: "list", elementType, list: elementsOfType(element), identity };
  if (element === "byte") {
    const bytes: Content<any>["bytes"] = (value, limit, slice) => {
      const array = asArray(value);
      const { start, end } = sliceBounds(slice, array.length);
      return readBytesLimited(array, limit, start, end);
    };
    return { shows: "bytes", bytes, identity };
  }

  const read = (value: any, limit: number, slice?: DecoderArgValues): [elements: unknown[], hasMore: boolean] => {
    const array = asArray(value);
    const { start, end } = sliceBounds(slice, array.length);
    const count = Math.min(end - start, limit);
    return [decodePrimitiveArray(array, element, count, start), end - start > count];
  };
  const list: Content<any>["list"] = (value, limit, visit, slice) => {
    const [elements, hasMore] = read(value, limit, slice);
    for (const item of elements) visit(item, element);
    return hasMore;
  };
  const text: Content<any>["text"] = (value, limit, slice) => {
    const [characters, hasMore] = read(value, limit, slice);
    return characters.join("") + (hasMore ? "..." : "");
  };
  return element === "char" ? { shows: "text", text, elementType, list, identity } : { shows: "list", elementType, list, identity };
}

function elementsOfType(type: string): Content<any>["list"] {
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

const stringText = (value: any, limit: number): string => (typeof value === "string" ? value : readJavaString(handleOf(value), limit));

const stringContent: Content<any> = {
  shows: "text",
  text: (value, limit) => truncateString(stringText(value, limit), limit),
  bytes: (value, limit) => utf8EncodeLimited(stringText(value, limit), limit),
};

// Object.toString() would call the hashCode() of the app.
const classAndHashCode = (value: any) => `${new RuntimeClassName().of(handleOf(value))}@${javaIdentityHashCode(value)}`;

// The rules for an object that no decoder is named for.
function viewOf(type: string, owner: string | undefined): Content<any>["shows"] {
  const view = owner && CONTENTS[owner].shows;
  // The name of an enum is a field, so reading it runs no code of the app.
  if (view && (owner === "java.lang.Enum" || !runsAppCode(type, owner))) return view;
  return hasOwnText(type) ? ["text", "fields"] : "fields";
}

function objectContent(type: string): Content<any> {
  const names = typeNames(type);
  const owner = Object.keys(CONTENTS).find((name) => names.includes(name));
  return {
    text: toText,
    reference: classAndHashCode,
    identity: (value) => new ObjectId(type, javaIdentityHashCode(value)),
    ...(owner && CONTENTS[owner]),
    shows: viewOf(type, owner),
  };
}

function runtimeType(declared: string | undefined): ((value: any) => string) | undefined {
  if (declared !== undefined && hasFixedType(declared)) return undefined;
  const className = new RuntimeClassName();
  const classes = new Map<string, Java.Wrapper>();
  return (value) => {
    const object = handleOf(value);
    const name = className.of(object);
    if (isArray(name)) return name;
    let javaClass = classes.get(name);
    if (!javaClass) classes.set(name, (javaClass = useClassOf(borrowAs(object, JAVA_OBJECT), name).class));
    // Class loaders can have different classes of one name, and ART ends the app if frooky reads a field of the wrong one.
    return isInstanceOf(object, javaClass.$h) ? name : JAVA_OBJECT;
  };
}

function membersOf(type: string, list: (type: string) => Member<any>[]): Member<any>[] {
  if (!isObject(type)) return [];
  return list(type).map((member) => ({ ...member, read: (object) => member.read(handleOf(object)) }));
}

export const javaReader: ValueReader<any> = {
  isNull: (value) => value === null || value === undefined || (value instanceof NativePointer && value.isNull()),
  runtimeType,
  typeNames: (type) => (isObject(type) ? typeNames(type) : [type]),
  nameInHookFile: (type, names) => [type, withoutPackage(type)].map(toJavaTypeName).find((name) => names.includes(name)),
  content: (type) => {
    if (type === JAVA_STRING) return stringContent;
    if (isPrimitive(type)) return numberContent(type);
    if (isArray(type)) return arrayContent(type);
    const box = BOXED[type];
    return box ? numberContent(box.primitive, box.unbox) : objectContent(type);
  },
  fields: (type) => membersOf(type, javaFields),
  getters: (type) => membersOf(type, javaGetters),
  defaultGetters: ["get*", "is*"],
  runsAppCode: (type, declaredBy) => isObject(type) && runsAppCode(type, declaredBy),
  isSame: (object, value) => value instanceof NativePointer && isSameObject(handleOf(object), value),
  namedConstants: ({ options, type, lookup: { declaringClass } }, asBits) => {
    const { class: className = declaringClass, fields = "*" } = (options ?? {}) as { class?: string; fields?: string };
    if (className === undefined) return undefined;
    const primitive = BOXED[type]?.primitive ?? type;
    const constants = classConstants(className, fields, primitive, declaringClass);
    const valueOf = (value: unknown) => (asBits ? javaBits(value, primitive)!.toNumber() : (value as number));
    return Object.fromEntries(Object.entries(constants).map(([name, value]) => [name, valueOf(value)]));
  },
  isSliceable: isArray,
  objectLimits: () => OBJECT_LIMITS,
  freeingReferences: inLocalFrame,
};
