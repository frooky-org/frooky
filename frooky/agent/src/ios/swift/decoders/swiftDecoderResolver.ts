import type { Decoder } from "../../../shared/decoders/baseDecoder";
import type { Decodable } from "../../../shared/decoders/decodable";
import type { DecoderResolver } from "../../../shared/decoders/decoderResolver";
import type { SwiftDecoderName } from "../../../shared/frookySettings";
import { SwiftBase64Decoder } from "./swiftBase64Decoder";
import { SwiftBitmaskDecoder, SwiftConstantsDecoder } from "./swiftConstantsDecoder";
import { SwiftHashCodeDecoder } from "./swiftHashCodeDecoder";
import { SwiftHexDecoder } from "./swiftHexDecoder";
import { floatSizeOf, integerInfoOf, rawValueTypeOf } from "./swiftNumbers";
import { SwiftDataStringDecoder, SwiftStringDecoder } from "./swiftStringDecoder";
import type { SwiftHookValue } from "./swiftValueDecoder";
import { SwiftValueDecoder } from "./swiftValueDecoder";
import { isDynamicSwiftType, qualifySwiftType, stripOptionalLayers } from "./swiftValueTypes";

export function supportsCustomDecoderType(typeName: string, decoder: "hex" | "base64" | "constant" | "bitmask"): boolean {
  if (isDynamicSwiftType(typeName)) return true;
  const base = stripOptionalLayers(typeName);
  if (decoder === "constant" || decoder === "bitmask") return integerInfoOf(base) !== undefined || rawValueTypeOf(base) !== undefined;
  if (decoder === "base64") return base === "Swift.String" || base === "Swift.Character" || base === "Foundation.Data";
  return (
    base === "Swift.String" ||
    base === "Swift.Character" ||
    base === "Foundation.Data" ||
    integerInfoOf(base) !== undefined ||
    floatSizeOf(base) !== undefined
  );
}

function assertSupportedType(type: string, decoder: "hex" | "base64" | "constant" | "bitmask"): void {
  if (!supportsCustomDecoderType(type, decoder)) {
    throw new Error(`decoder '${decoder}' doesn't decode a value of type '${type}'`);
  }
}

const CUSTOM_DECODERS: Record<SwiftDecoderName, (decodable: Decodable) => Decoder<SwiftHookValue>> = {
  string: (decodable) =>
    stripOptionalLayers(decodable.type) === "Foundation.Data" ? new SwiftDataStringDecoder(decodable) : new SwiftStringDecoder(decodable),
  hex: (decodable) => {
    assertSupportedType(decodable.type, "hex");
    return new SwiftHexDecoder(decodable);
  },
  base64: (decodable) => {
    assertSupportedType(decodable.type, "base64");
    return new SwiftBase64Decoder(decodable);
  },
  constant: (decodable) => {
    assertSupportedType(decodable.type, "constant");
    return new SwiftConstantsDecoder(decodable);
  },
  bitmask: (decodable) => {
    assertSupportedType(decodable.type, "bitmask");
    return new SwiftBitmaskDecoder(decodable);
  },
  hashCode: (decodable) => new SwiftHashCodeDecoder(decodable, typeDecoder(decodable)),
};

function typeDecoder(decodable: Decodable): Decoder<SwiftHookValue> {
  if (decodable.type === "Swift.String" || decodable.type === "Swift.Character") return new SwiftStringDecoder(decodable);
  return new SwiftValueDecoder(decodable);
}

export const SwiftDecoderResolver: DecoderResolver<SwiftHookValue> = {
  resolveDecoder(decodable: Decodable): Decoder<SwiftHookValue> {
    const qualified = { ...decodable, type: qualifySwiftType(decodable.type) };
    const decoder = qualified.settings.decoder;
    if (decoder !== undefined) {
      const factory = CUSTOM_DECODERS[decoder as SwiftDecoderName];
      if (!factory) throw new Error(`Unknown decoder of Swift hooks: "${decoder}"`);
      return factory(qualified);
    }
    return typeDecoder(qualified);
  },
};
