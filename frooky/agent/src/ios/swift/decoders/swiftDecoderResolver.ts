import type { Decodable } from "../../../shared/decoders/decodable";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import type { DecoderResolver } from "../../../shared/decoders/decoderResolver";
import { ValueDecoder } from "../../../shared/decoders/valueDecoder";
import { valueOfType } from "./swiftContents";
import { swiftReader } from "./swiftFields";
import { swiftRegistry } from "./swiftRegistry";
import type { SwiftHookValue } from "./swiftValues";
import { qualifySwiftType } from "./swiftValueTypes";

class SwiftDecoder extends ValueDecoder<SwiftHookValue> {
  override decode(value: SwiftHookValue): DecodedValue {
    return super.decode(valueOfType(value, this.type));
  }
}

export const SwiftDecoderResolver: DecoderResolver<SwiftHookValue> = {
  resolveDecoder: (decodable: Decodable) =>
    new SwiftDecoder({ ...decodable, type: qualifySwiftType(decodable.type) }, swiftReader(decodable), swiftRegistry),
};
