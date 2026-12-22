import type { Decoder } from "../../shared/decoders/baseDecoder";
import type { Decodable } from "../../shared/decoders/decodable";
import type { DecoderResolver } from "../../shared/decoders/decoderResolver";
import type { NativeTypeContext } from "../nativeStructs";
import { isStructDefinition, structLayout, structPointer } from "../nativeStructs";
import { NativeNamedTypeDecoder } from "./nativeNamedTypeDecoder";
import { NativeStructDecoder } from "./nativeStructDecoder";

// Resolves what `types` of a hook file and the tables of the platform say about a type, before the decoder of the type
// itself: a struct by its fields, and a name by the C type it stands for. A `decoder:` wins over a struct.
export function resolveNamedTypes(resolver: DecoderResolver<NativePointer>, context: NativeTypeContext = {}): DecoderResolver<NativePointer> {
  const resolveDecoder = (decodable: Decodable): Decoder<NativePointer> => {
    const struct = decodable.settings.decoder === undefined ? structPointer(decodable.type, decodable.types, context) : undefined;
    if (struct && isStructDefinition(struct.definition)) {
      return new NativeStructDecoder(
        decodable,
        structLayout(struct.name, struct.definition, decodable.types, context),
        struct.pointers,
        resolveDecoder,
      );
    }
    if (struct && "decoder" in struct.definition && struct.pointers === 1) {
      return resolver.resolveDecoder({ ...decodable, settings: { ...decodable.settings, decoder: struct.definition.decoder } });
    }
    return decodable.cType === undefined
      ? resolver.resolveDecoder(decodable)
      : new NativeNamedTypeDecoder(decodable, resolver.resolveDecoder({ ...decodable, type: decodable.cType }));
  };
  return { resolveDecoder };
}
