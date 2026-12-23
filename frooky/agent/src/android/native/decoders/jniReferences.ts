import { ObjectId } from "../../../shared/decoders/decodedValue";
import { isSetBytes, setBytes, setNotSupported } from "../../../shared/hook/setValue";
import { toJavaTypeName } from "../../../shared/inputParsing/inputJavaNames";
import type { NativeObjects } from "../../../shared/native/decoders/nativeRegistry";
import { formatHashCode } from "../../../shared/utils";
import { javaReference } from "../../java/javaReference";
import { identityHashCode, isExceptionPending, RuntimeClassName } from "../../java/jni";

const address = (value: NativePointer): string => value.toString();

// A reference differs from call to call, so its object is identified as in the events of Java hooks.
function contentOf(): ReturnType<NativeObjects["contentOf"]> {
  const className = new RuntimeClassName();
  return {
    shows: "reference",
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
  return { isType: (type) => types.includes(type), contentOf, create };
}
