import type Java from "frida-java-bridge";
import type { DecoderResolver } from "../../../shared/decoders/decoderResolver";
import type { Registry } from "../../../shared/decoders/decoderTypes";
import { ValueDecoder } from "../../../shared/decoders/valueDecoder";
import { toJavaTypeName } from "../../../shared/inputParsing/inputJavaNames";
import { javaReader } from "./javaReader";
import { JAVA_REGISTRY } from "./javaRegistry";

const registry: Registry = {
  settingsOf: (type) => JAVA_REGISTRY.types[toJavaTypeName(type)],
  decoders: JAVA_REGISTRY.decoders,
};

export const JavaDecoderResolver: DecoderResolver<Java.Wrapper> = {
  resolveDecoder: (decodable) => new ValueDecoder(decodable, javaReader, registry),
};
