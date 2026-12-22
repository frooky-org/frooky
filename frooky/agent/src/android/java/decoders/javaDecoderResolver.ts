import type Java from "frida-java-bridge";
import type { Decoder } from "../../../shared/decoders/baseDecoder";
import type { Decodable } from "../../../shared/decoders/decodable";
import type { DecoderResolver } from "../../../shared/decoders/decoderResolver";
import type { JavaDecoderName } from "../../../shared/frookySettings";
import { JAVA_STRING } from "../jni";
import { JavaArrayDecoder } from "./javaArrayDecoder";
import { JavaBase64Decoder } from "./javaBase64Decoder";
import { JavaByteArrayDecoder } from "./javaByteArrayDecoder";
import { JavaConstantsDecoder } from "./javaConstantsDecoder";
import { JavaBitmaskDecoder } from "./javaBitmaskDecoder";
import { JavaGetterDecoder } from "./javaGetterDecoder";
import { JavaHashCodeDecoder } from "./javaHashCodeDecoder";
import { JavaHexDecoder } from "./javaHexDecoder";
import { JavaOverrideDecoder } from "./javaOverrideDecoder";
import { JavaPrimitiveDecoder } from "./javaPrimitiveDecoder";
import { JavaReferenceTypeDecoder } from "./javaReferenceTypeDecoder";
import { JavaStringDecoder } from "./javaStringDecoder";

export type DecoderConstructor = { new (decodable: Decodable): Decoder<Java.Wrapper> };

// Lazy to break circular import: JavaGetterDecoder imports this module via decodeGetterValues().
let customDecoderRegistry: Record<JavaDecoderName, DecoderConstructor> | undefined;
function getCustomDecoderRegistry(): Record<JavaDecoderName, DecoderConstructor> {
  return (customDecoderRegistry ??= {
    string: JavaStringDecoder,
    base64: JavaBase64Decoder,
    hex: JavaHexDecoder,
    hashCode: JavaHashCodeDecoder,
    constant: JavaConstantsDecoder,
    bitmask: JavaBitmaskDecoder,
    getters: JavaGetterDecoder,
  });
}

export const JAVA_PRIMITIVE_TYPES = new Set(["int", "long", "short", "byte", "char", "boolean", "float", "double"]);

function resolveTypeDecoder(decodable: Decodable): Decoder<Java.Wrapper> {
  if (decodable.type === "[B") {
    return new JavaByteArrayDecoder(decodable);
  } else if (decodable.type.startsWith("[")) {
    return new JavaArrayDecoder(decodable);
  } else if (JAVA_PRIMITIVE_TYPES.has(decodable.type) || decodable.type === "void" || decodable.type === JAVA_STRING) {
    // Frida unwraps java.lang.String to a JS string.
    return new JavaPrimitiveDecoder(decodable);
  } else {
    return new JavaReferenceTypeDecoder(decodable);
  }
}

export const JavaDecoderResolver: DecoderResolver<Java.Wrapper> = {
  resolveDecoder(decodable: Decodable): Decoder<Java.Wrapper> {
    if (decodable.settings.decoder) {
      const CustomDecoderClass = getCustomDecoderRegistry()[decodable.settings.decoder as JavaDecoderName];
      if (!CustomDecoderClass) {
        throw new Error(`Unknown custom decoder: "${decodable.settings.decoder}"`);
      }
      return new JavaOverrideDecoder(decodable, new CustomDecoderClass(decodable), resolveTypeDecoder(decodable));
    }
    return resolveTypeDecoder(decodable);
  },
};
