import Java from "frida-java-bridge";
import { utf8EncodeLimited } from "../../../shared/bytes";
import type { TypeEntry } from "../../../shared/decoders/decoderTypes";
import { formatHashCode, truncateString } from "../../../shared/utils";
import { classFactoryOf } from "../javaClassFactories";
import type { JniReturnType } from "../jni";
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
} from "../jni";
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

// The bridge looks for the types in java.lang.Class in the class loader of `javaClass`, which can lack them.
export const classObjectOf = (javaClass: Java.Wrapper): Java.Wrapper => Java.cast(javaClass.class, useJavaClass("java.lang.Class"));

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

type CastWithOwnership = { cast(object: Java.Wrapper | NativePointer, javaClass: Java.Wrapper, owned: boolean): Java.Wrapper };

// Only valid as long as the reference of `object`. Java.cast() creates a global reference that Frida deletes later on its
// JS thread, and the app's threads wait for that: ~50 us per call on ARM64 emulators.
export function borrowAs(object: Java.Wrapper | NativePointer, className: string): Java.Wrapper {
  return (Java.classFactory as unknown as CastWithOwnership).cast(object, useJavaClass(className), false);
}

type ArrayType = { fromJni(handle: NativePointer, env: Java.Env, owned: boolean): Java.Wrapper };

// Only valid as long as `reference`, see borrowAs().
export function wrapPrimitiveArray(reference: NativePointer, type: string): Java.Wrapper {
  const classFactory = Java.classFactory as unknown as { _getType(typeName: string): ArrayType };
  return classFactory._getType(type).fromJni(reference, Java.vm.getEnv(), false);
}

// The JNI reference of a wrapped object, which arrays don't have.
export function objectHandle(value: Java.Wrapper): NativePointer | undefined {
  const handle: unknown = value.$h;
  return handle instanceof NativePointer ? handle : undefined;
}

export const handleOf = (value: Java.Wrapper | NativePointer): NativePointer => (value instanceof NativePointer ? value : value.$h);

// Use System.identityHashCode() instead of hashCode() to avoid running app code or changing on mutation.
export function javaIdentityHashCode(instance: Java.Wrapper | NativePointer): string {
  const handle = instance instanceof NativePointer ? instance : objectHandle(instance);
  if (handle) return formatHashCode(identityHashCode(handle));
  if (Array.isArray(instance)) throw new Error("Frida only passes the elements of an array of objects, not the array itself");
  return formatHashCode(useJavaClass("java.lang.System").identityHashCode(instance));
}

// How the values of a class are read, for its entry in javaRegistry.ts.

type Read<TName extends "list" | "map" | "text" | "bytes"> = NonNullable<TypeEntry<any>[TName]>;

export const toText: Read<"text"> = (value, limit) => truncateString(javaText(handleOf(value), limit), limit);

const name = new JavaField("java.lang.Enum", "_name"); // The bridge adds the `_`, as there is also a method name().
export const enumName: Read<"text"> = (value) => readJavaString(name.read(handleOf(value)), Infinity);

const getTime = new JavaMethod<Int64>("java.util.Date", "getTime", "()J", "int64");
export const isoTime: Read<"text"> = (value) => new Date(Number(getTime.call(handleOf(value)))).toISOString();

export const elements: Read<"list"> = (value, limit, visit) => visitElements(handleOf(value), limit, (element) => visit(element));

export const mapEntries: Read<"map"> = (value, limit, visit) => visitEntries(handleOf(value), limit, visit);

const valueSet = new JavaMethod("android.content.ContentValues", "valueSet", "()Ljava/util/Set;");
export const contentValues: Read<"map"> = (value, limit, visit) => visitEntries(handleOf(value), limit, visit, valueSet);

// Of a duplicate, as reading the bytes moves the position.
export const remainingBytes: Read<"bytes"> = (value, limit) => {
  const buffer = borrowAs(handleOf(value), "java.nio.ByteBuffer");
  const remaining: number = borrowAs(handleOf(value), "java.nio.Buffer").remaining();
  const length = Math.min(remaining, limit);
  if (length === 0) return [new Uint8Array(0), remaining > 0];
  const duplicate = Java.cast(buffer.duplicate(), useJavaClass("java.nio.ByteBuffer"));
  return inLocalFrame(() => {
    const bytes = newByteArray(length);
    duplicate.get.overload("[B").call(duplicate, wrapPrimitiveArray(bytes, "[B"));
    return [readByteArray(bytes, length)[0], remaining > length];
  });
};

const toByteArray = new JavaMethod("java.math.BigInteger", "toByteArray", "()[B");
export const unsignedBytes: Read<"bytes"> = (value, limit) =>
  inLocalFrame(() => {
    const [bytes, hasMore] = readByteArray(toByteArray.call(handleOf(value)), limit === Infinity ? limit : limit + 1);
    // A 0 is in front if the highest bit of the number is set, as it would be negative otherwise.
    const start = bytes[0] === 0 && bytes.length > 1 ? 1 : 0;
    return [bytes.slice(start, start + limit), hasMore || bytes.length - start > limit];
  });

const stringText = (value: any, limit: number): string => (typeof value === "string" ? value : readJavaString(handleOf(value), limit));

export const stringEntry: TypeEntry<any> = {
  decoder: "string",
  text: (value, limit) => truncateString(stringText(value, limit), limit),
  bytes: (value, limit) => utf8EncodeLimited(stringText(value, limit), limit),
};

export function numberEntry(type: string, read = (value: any): any => value): TypeEntry<any> {
  const bitsOf = type === "float" || type === "double" ? javaFloatBits : javaBits;
  return {
    decoder: "number",
    number: type === "long" ? (value) => String(read(value)) : read,
    text: (value) => String(read(value)),
    ...(type !== "boolean" && { bits: (value) => bitsOf(read(value), type)! }),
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
