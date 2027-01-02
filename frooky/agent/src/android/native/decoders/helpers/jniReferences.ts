import { utf8EncodeLimited } from "../../../../shared/bytes";
import { ObjectId } from "../../../../shared/decoders/framework/decodedValue";
import type { TypeRule } from "../../../../shared/decoders/framework/decoderTypes";
import { isSetBytes, setBytes, setNotSupported } from "../../../../shared/hook/setValue";
import { logTypeName } from "../../../../shared/logTypeName";
import type { NativeObjects } from "../../../../shared/native/decoders/framework/nativeRegistry";
import { cutText, formatHashCode } from "../../../../shared/utils";
import { isJavaReference, prepareReferences } from "../../../java/artReferences";
import { javaReference } from "../../../java/javaReference";
import { identityHashCode, isExceptionPending, readByteArray, readJavaString, RuntimeClassName } from "../../../java/jni";

const address = (value: NativePointer): string => value.toString();

// The text of a `jstring` and the bytes of a `jbyteArray`, which are objects of Java and have a length.
const CONTENT: Record<string, TypeRule<NativePointer>> = {
  jstring: {
    decoder: "string",
    isText: true,
    text: (value, limit) => cutText(readJavaString(value, limit), limit),
    bytes: (value, limit) => utf8EncodeLimited(readJavaString(value, limit), limit),
  },
  jbyteArray: { decoder: "bytes", bytes: readByteArray },
};

const CLASSES: Record<string, { jniName: string; name: string } | undefined> = {
  jstring: { jniName: "java/lang/String", name: "a String" },
  jbyteArray: { jniName: "[B", name: "a byte[]" },
};

// The value is only declared to be a reference, and ART ends the app if frooky reads another one.
function checkReference(value: NativePointer, type?: string): void {
  const wanted = type === undefined ? undefined : CLASSES[type];
  if (!isJavaReference(value, wanted?.jniName)) throw new Error(`${value} is no reference to ${wanted?.name ?? "a Java object"}`);
}

// ART also ends the app if frooky reads an object while an exception is pending.
function checked<A extends unknown[], R>(type: string, read: (value: NativePointer, ...args: A) => R): (value: NativePointer, ...args: A) => R {
  return (value, ...args) => {
    if (isExceptionPending()) throw new Error("a Java exception is pending");
    checkReference(value, type);
    return read(value, ...args);
  };
}

// A reference differs from call to call, so its object is identified as in the events of Java hooks.
function ruleFor(type: string): ReturnType<NativeObjects["ruleFor"]> {
  const className = new RuntimeClassName();
  const { decoder = "reference", isText, text, bytes } = CONTENT[type] ?? {};
  return {
    decoder,
    isText,
    ...(text && { text: checked(type, text) }),
    ...(bytes && { bytes: checked(type, bytes) }),
    reference: address,
    identity: (value) => {
      if (isExceptionPending()) return address(value);
      checkReference(value);
      const id = formatHashCode(identityHashCode(value));
      return new ObjectId(`${logTypeName(className.of(value))}@${id}`, id);
    },
  };
}

const create: NativeObjects["create"] = (type, set) => {
  if (type === "jstring") {
    if (typeof set !== "string") throw setNotSupported(type, set, "needs text or '~' (NULL)");
    return () => javaReference(set);
  }
  if (type !== "jbyteArray") throw setNotSupported(type, set, "frooky can only set it to '~' (NULL)");
  if (!isSetBytes(set)) throw setNotSupported(type, set, "needs { hex: ... }, { base64: ... } or '~' (NULL)");
  const bytes = setBytes(set);
  return () => javaReference(bytes);
};

export function jniReferences(types: readonly string[]): NativeObjects {
  return { isType: (type) => types.includes(type), isSliceable: (type) => type === "jbyteArray", prepare: prepareReferences, ruleFor, create };
}
