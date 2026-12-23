import { utf8EncodeLimited } from "../../../shared/bytes";
import { ObjectId } from "../../../shared/decoders/decodedValue";
import type { TypeEntry } from "../../../shared/decoders/decoderTypes";
import { isSetBytes, setBytes, setNotSupported } from "../../../shared/hook/setValue";
import { toJavaTypeName } from "../../../shared/inputParsing/inputJavaNames";
import type { NativeObjects } from "../../../shared/native/decoders/nativeRegistry";
import { formatHashCode, truncateString } from "../../../shared/utils";
import { javaReference } from "../../java/javaReference";
import { identityHashCode, isExceptionPending, readByteArray, readJavaString, RuntimeClassName } from "../../java/jni";

const address = (value: NativePointer): string => value.toString();

// The text of a `jstring` and the bytes of a `jbyteArray`, which are objects of Java and have a length.
const CONTENT: Record<string, TypeEntry<NativePointer>> = {
  jstring: {
    decoder: "string",
    text: (value, limit) => truncateString(readJavaString(value, limit), limit),
    bytes: (value, limit) => utf8EncodeLimited(readJavaString(value, limit), limit),
  },
  jbyteArray: { decoder: "bytes", bytes: readByteArray },
};

// ART ends the app if frooky reads an object while an exception is pending.
function whileNoExceptionIsPending<A extends unknown[], R>(read: (...args: A) => R): (...args: A) => R {
  return (...args) => {
    if (isExceptionPending()) throw new Error("a Java exception is pending");
    return read(...args);
  };
}

// A reference differs from call to call, so its object is identified as in the events of Java hooks.
function ruleFor(type: string): ReturnType<NativeObjects["ruleFor"]> {
  const className = new RuntimeClassName();
  const { decoder = "reference", text, bytes } = CONTENT[type] ?? {};
  return {
    decoder,
    ...(text && { text: whileNoExceptionIsPending(text) }),
    ...(bytes && { bytes: whileNoExceptionIsPending(bytes) }),
    reference: address,
    identity: (value) =>
      isExceptionPending() ? address(value) : new ObjectId(toJavaTypeName(className.of(value)), formatHashCode(identityHashCode(value))),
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
  return { isType: (type) => types.includes(type), isSliceable: (type) => type === "jbyteArray", ruleFor, create };
}
