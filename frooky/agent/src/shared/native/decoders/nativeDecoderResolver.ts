import type { Decoder } from "../../decoders/baseDecoder";
import type { Decodable } from "../../decoders/decodable";
import type { DecoderResolver } from "../../decoders/decoderResolver";
import { DecoderLookup } from "../../decoders/decoderLookup";
import type { Registry, ValueLookup } from "../../decoders/decoderTypes";
import { ValueDecoder } from "../../decoders/valueDecoder";
import { CTypes, typeParts } from "../nativeTypes";
import { NATIVE_DECODERS } from "./nativeDecoders";
import { NativeReader } from "./nativeReader";
import type { NativeRegistry } from "./nativeRegistry";

// What the registry says about the class of an object, or the decoder that it has for a pointer to a struct, e.g.
// `struct sockaddr *`. A struct of the hook file wins.
const settingsIn =
  ({ definitions, registry }: CTypes): Registry["settingsOf"] =>
  (type) => {
    const { name, declarator } = typeParts(type);
    const known = declarator === "*" && !Object.hasOwn(definitions, name) ? registry.types[name] : undefined;
    return typeof known === "object" && "decoder" in known ? known : registry.objects?.settingsOf?.(type);
  };

const registryOf = (types: CTypes): Registry => ({ settingsOf: settingsIn(types), decoders: NATIVE_DECODERS });

export function nativeDecoder(decodable: Decodable, types: CTypes): Decoder<NativePointer> {
  return new ValueDecoder(decodable, new NativeReader(types), registryOf(types));
}

// For values of C or Objective-C in one of another language.
export const nativeLookup = (decodable: Decodable, types: CTypes): ValueLookup<NativePointer> =>
  new DecoderLookup(decodable, new NativeReader(types), registryOf(types));

export function nativeDecoderResolver(registry: NativeRegistry): DecoderResolver<NativePointer> {
  return { resolveDecoder: (decodable) => nativeDecoder(decodable, new CTypes(registry, decodable.types)) };
}
