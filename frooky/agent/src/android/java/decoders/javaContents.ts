import Java from "frida-java-bridge";
import type { Content } from "../../../shared/decoders/valueReader";
import { truncateString } from "../../../shared/utils";
import { inLocalFrame, JavaField, JavaMethod, javaText, newByteArray, readByteArray, readJavaString, visitElements, visitEntries } from "../jni";
import { bundleEntries } from "./javaBundle";
import { borrowAs, handleOf, useJavaClass, wrapPrimitiveArray } from "./javaValues";

type View<TName extends "list" | "map" | "text" | "bytes"> = NonNullable<Content<any>[TName]>;

export const toText: View<"text"> = (value, limit) => truncateString(javaText(handleOf(value), limit), limit);

const name = new JavaField("java.lang.Enum", "_name"); // The bridge adds the `_`, as there is also a method name().
const enumName: View<"text"> = (value) => readJavaString(name.read(handleOf(value)), Infinity);

const getTime = new JavaMethod<Int64>("java.util.Date", "getTime", "()J", "int64");
const isoTime: View<"text"> = (value) => new Date(Number(getTime.call(handleOf(value)))).toISOString();

const elements: View<"list"> = (value, limit, visit) => visitElements(handleOf(value), limit, (element) => visit(element));

const mapEntries: View<"map"> = (value, limit, visit) => visitEntries(handleOf(value), limit, visit);

const valueSet = new JavaMethod("android.content.ContentValues", "valueSet", "()Ljava/util/Set;");
const contentValues: View<"map"> = (value, limit, visit) => visitEntries(handleOf(value), limit, visit, valueSet);

// Of a duplicate, as reading the bytes moves the position.
const remainingBytes: View<"bytes"> = (value, limit) => {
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
const unsignedBytes: View<"bytes"> = (value, limit) =>
  inLocalFrame(() => {
    const [bytes, hasMore] = readByteArray(toByteArray.call(handleOf(value)), limit === Infinity ? limit : limit + 1);
    // A 0 is in front if the highest bit of the number is set, as it would be negative otherwise.
    const start = bytes[0] === 0 && bytes.length > 1 ? 1 : 0;
    return [bytes.slice(start, start + limit), hasMore || bytes.length - start > limit];
  });

// How the objects of a class or an interface are read, if they have more than their toString() and their fields. The first one
// that an object fits wins: a Map of the app can be an Iterable too.
export const CONTENTS: Readonly<Record<string, Partial<Content<any>>>> = {
  "java.lang.Enum": { shows: "text", text: enumName },
  "java.util.Map": { shows: "map", map: mapEntries },
  "android.content.ContentValues": { shows: "map", map: contentValues },
  "android.os.BaseBundle": { shows: "map", map: bundleEntries },
  // Reading the elements of these changes them.
  "android.database.CursorJoiner": { shows: "fields" },
  "android.text.TextUtils$StringSplitter": { shows: "fields" },
  "java.nio.file.DirectoryStream": { shows: "fields" },
  "java.util.ServiceLoader": { shows: "fields" },
  "java.lang.Iterable": { shows: "list", list: elements },
  "java.nio.ByteBuffer": { shows: "bytes", bytes: remainingBytes },
  "java.math.BigInteger": { bytes: unsignedBytes },
  "java.util.Date": { text: isoTime },
};
