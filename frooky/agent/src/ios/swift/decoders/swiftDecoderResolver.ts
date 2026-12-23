import type { Decodable } from "../../../shared/decoders/decodable";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import type { DecoderResolver } from "../../../shared/decoders/decoderResolver";
import type { Registry } from "../../../shared/decoders/decoderTypes";
import { ValueDecoder } from "../../../shared/decoders/valueDecoder";
import { objcObjects } from "../../objc/decoders/objcObjects";
import { valueOfType } from "./swiftContents";
import { SwiftReader } from "./swiftReader";
import { SWIFT_REGISTRY } from "./swiftRegistry";
import type { SwiftHookValue } from "./swiftValues";
import { qualifySwiftType } from "./swiftValueTypes";

const registry: Registry = {
  settingsOf: (type) => {
    const name = type.replace(/<.*/, "");
    return Object.hasOwn(SWIFT_REGISTRY.types, name) ? SWIFT_REGISTRY.types[name] : objcObjects.settingsOf!(type);
  },
  decoders: {},
};

class SwiftDecoder extends ValueDecoder<SwiftHookValue> {
  override decode(value: SwiftHookValue): DecodedValue {
    return super.decode(valueOfType(value, this.type));
  }
}

export const SwiftDecoderResolver: DecoderResolver<SwiftHookValue> = {
  resolveDecoder(decodable: Decodable) {
    const { type, settings, settingsByType } = decodable;
    const reader = new SwiftReader(settingsByType !== undefined || settings.decoder !== undefined);
    return new SwiftDecoder({ ...decodable, type: qualifySwiftType(type) }, reader, registry);
  },
};
