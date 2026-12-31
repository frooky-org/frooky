import Java from "frida-java-bridge";
import { textOfBytes, utf8BytesOf, utf8EncodeLimited } from "../../../../shared/bytes";
import type { ValueReaders } from "../../../../shared/decoders/framework/valueConverter";
import { cutText, exactInteger, formatHashCode } from "../../../../shared/utils";
import { borrowAs, wrapPrimitiveArray } from "../../javaBridgeWorkarounds";
import { classFactoryOf } from "../../javaClassFactories";
import type { JniReturnType } from "../../jni";
import {
  identityHashCode,
  inLocalFrame,
  isSameObject,
  JAVA_OBJECT,
  JavaField,
  JavaMethod,
  javaText,
  newByteArray,
  readByteArray,
  readJavaString,
  visitElements,
  visitEntries,
} from "../../jni";
import { javaBits, javaFloatBits } from "./javaBits";

const classCache = new Map<string, Java.Wrapper>();

export function useJavaClass(className: string): Java.Wrapper {
  let javaClass = classCache.get(className);
  if (!javaClass) {
    javaClass = Java.use(className);
    classCache.set(className, javaClass);
  }
  return javaClass;
}

export function useClassOf(instance: Java.Wrapper, className: string): Java.Wrapper {
  let javaClass = classCache.get(className);
  if (!javaClass) {
    try {
      javaClass = Java.use(className);
    } catch {
      const loader = Java.cast(instance, useJavaClass(JAVA_OBJECT)).getClass().getClassLoader();
      javaClass = classFactoryOf(loader).use(className);
    }
    classCache.set(className, javaClass);
  }
  return javaClass;
}

// For a superclass, which only the class loader of the subclass may know, or know another class by its name.
export function useClassObject(javaClass: Java.Wrapper): Java.Wrapper {
  const className: string = javaClass.getName();
  let known: Java.Wrapper | undefined;
  try {
    known = useJavaClass(className);
  } catch {
    // Not in the class loader of the app.
  }
  if (known && isSameObject(known.class.$h, javaClass.$h)) return known;
  return classFactoryOf(javaClass.getClassLoader()).use(className);
}

// The JNI reference of a wrapped object, which arrays don't have.
export function objectHandle(value: Java.Wrapper): NativePointer | undefined {
  const handle: unknown = value.$h;
  return handle instanceof NativePointer ? handle : undefined;
}

export const handleOf = (value: Java.Wrapper | NativePointer): NativePointer => (value instanceof NativePointer ? value : value.$h);

// A wrapper for a reference, without the global reference of Java.cast(). An array of objects stays a reference.
export function wrapped(reference: NativePointer, className: string): Java.Wrapper | NativePointer {
  if (className.startsWith("[")) return className.length === 2 ? wrapPrimitiveArray(reference, className) : reference;
  return borrowAs(reference, classCache.get(className) ?? useClassOf(borrowAs(reference, useJavaClass(JAVA_OBJECT)), className));
}

// Use System.identityHashCode() instead of hashCode() to avoid running app code or changing on mutation.
export function javaIdentityHashCode(instance: Java.Wrapper | NativePointer): string {
  const handle = instance instanceof NativePointer ? instance : objectHandle(instance);
  if (handle) return formatHashCode(identityHashCode(handle));
  if (Array.isArray(instance)) throw new Error("Frida only passes the elements of an array of objects, not the array itself");
  return formatHashCode(useJavaClass("java.lang.System").identityHashCode(instance));
}

// How the values of a class are read, for javaValueConverter.ts.

type Read<TName extends "list" | "map" | "text" | "bytes"> = NonNullable<ValueReaders<any>[TName]>;

export const toText: Read<"text"> = (value, limit) => cutText(javaText(handleOf(value), limit), limit);

export const textBytes: Read<"bytes"> = (value, limit) => utf8BytesOf(toText(value, limit)!, limit);

const name = new JavaField("java.lang.Enum", "_name"); // The bridge adds the `_`, as there is also a method name().
export const enumName: Read<"text"> = (value) => [readJavaString(name.read(handleOf(value)), Infinity), false];

// The number if it is beyond the dates of JavaScript, e.g. Long.MAX_VALUE for what never expires.
export function isoTimeOf(milliseconds: number | string): number | string {
  const date = new Date(Number(milliseconds));
  return Number.isNaN(date.getTime()) ? milliseconds : date.toISOString();
}

const getTime = new JavaMethod<Int64>("java.util.Date", "getTime", "()J", "int64");
export const isoTime: Read<"text"> = (value) => [String(isoTimeOf(exactInteger(getTime.call(handleOf(value))))), false];

export const elements: Read<"list"> = (value, limit, visit) => visitElements(handleOf(value), limit, (element) => visit(element));

export const mapEntries: Read<"map"> = (value, limit, visit) => visitEntries(handleOf(value), limit, visit);

const valueSet = new JavaMethod("android.content.ContentValues", "valueSet", "()Ljava/util/Set;");
export const contentValues: Read<"map"> = (value, limit, visit) => visitEntries(handleOf(value), limit, visit, valueSet);

const remainingOf = new JavaMethod<number>("java.nio.Buffer", "remaining", "()I", "int32");
const duplicateOf = new JavaMethod("java.nio.ByteBuffer", "duplicate", "()Ljava/nio/ByteBuffer;");
const getBytes = new JavaMethod("java.nio.ByteBuffer", "get", "([B)Ljava/nio/ByteBuffer;", "pointer", ["pointer"]);

// Of a duplicate, as reading the bytes moves the position.
export const remainingBytes: Read<"bytes"> = (value, limit) => {
  const buffer = handleOf(value);
  const remaining = remainingOf.call(buffer);
  const length = Math.min(remaining, limit);
  if (length === 0) return [new Uint8Array(0), remaining > 0];
  return inLocalFrame(() => {
    const bytes = newByteArray(length);
    getBytes.call(duplicateOf.call(buffer), bytes);
    return [readByteArray(bytes, length)[0], remaining > length];
  });
};

// Not its toString(), which only has the position and the limit.
export const remainingText: Read<"text"> = (value, limit) => textOfBytes(...remainingBytes(value, limit));

export const digits = (value: any): string => javaText(handleOf(value), Infinity);

const toByteArray = new JavaMethod("java.math.BigInteger", "toByteArray", "()[B");
export const unsignedBytes: Read<"bytes"> = (value, limit) =>
  inLocalFrame(() => {
    const [bytes, hasMore] = readByteArray(toByteArray.call(handleOf(value)), limit === Infinity ? limit : limit + 1);
    if (bytes[0] >= 0x80) throw new Error("it is negative, and its bytes are also those of a positive number");
    // A 0 is in front if the highest bit of the number is set, as it would be negative otherwise.
    const start = bytes[0] === 0 && bytes.length > 1 ? 1 : 0;
    return [bytes.slice(start, start + limit), hasMore || bytes.length - start > limit];
  });

const stringText = (value: any, limit: number): string => (typeof value === "string" ? value : readJavaString(handleOf(value), limit));

export const stringReaders: ValueReaders<any> = {
  isText: true,
  text: (value, limit) => cutText(stringText(value, limit), limit),
  bytes: (value, limit) => utf8EncodeLimited(stringText(value, limit), limit),
};

// JSON has no number for these. As text, as Java writes them: `NaN`, `Infinity` and `-Infinity`.
const finiteOrText = (value: number): number | string => (Number.isFinite(value) ? value : String(value));

// The primitives with a value that JSON doesn't have.
export const TO_JSON: Record<string, (value: any) => number | string> = { long: exactInteger, float: finiteOrText, double: finiteOrText };

const BIT_COUNTS: Record<string, number> = { boolean: 8, byte: 8, short: 16, char: 16, int: 32, long: 64 };

export function numberReaders(type: string, read = (value: any): any => value): ValueReaders<any> {
  const bitsOf = type === "float" || type === "double" ? javaFloatBits : javaBits;
  const toJson = TO_JSON[type];
  return {
    number: toJson ? (value) => toJson(read(value)) : read,
    text: (value) => [String(read(value)), false],
    bits: (value) => bitsOf(read(value), type)!,
    ...(Object.hasOwn(BIT_COUNTS, type) && { bitCount: BIT_COUNTS[type] }),
  };
}

type Boxed = { primitive: string; unbox: (value: any) => unknown };

function boxed(className: string, primitive: string, signature: string, jniType: JniReturnType, convert = (raw: any): unknown => raw): Boxed {
  const method = new JavaMethod<unknown>(className, `${primitive}Value`, `()${signature}`, jniType);
  return { primitive, unbox: (value) => convert(method.call(handleOf(value))) };
}

export const BOXED: Record<string, Boxed> = {
  "java.lang.Boolean": boxed("java.lang.Boolean", "boolean", "Z", "uint8", (raw) => raw !== 0),
  "java.lang.Byte": boxed("java.lang.Byte", "byte", "B", "int8"),
  "java.lang.Character": boxed("java.lang.Character", "char", "C", "uint16", (raw) => String.fromCharCode(raw)),
  "java.lang.Short": boxed("java.lang.Short", "short", "S", "int16"),
  "java.lang.Integer": boxed("java.lang.Integer", "int", "I", "int32"),
  "java.lang.Long": boxed("java.lang.Long", "long", "J", "int64"),
  "java.lang.Float": boxed("java.lang.Float", "float", "F", "float"),
  "java.lang.Double": boxed("java.lang.Double", "double", "D", "double"),
};
