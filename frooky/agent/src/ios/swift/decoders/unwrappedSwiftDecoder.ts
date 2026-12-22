import { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { unwrapInterceptorValue } from "../swiftBridgeWorkarounds";
import type { SwiftHookValue } from "./swiftValueDecoder";
import { decodeSwiftValue } from "./swiftValueDecoder";
import { runtimeBaseType, stripOptionalLayers } from "./swiftValueTypes";

// A decoder that gets the value of an Optional, and decodes nil as null.
export abstract class UnwrappedSwiftDecoder extends Decoder<SwiftHookValue> {
  protected readonly baseType = stripOptionalLayers(this.type);

  decode(value: SwiftHookValue): DecodedValue {
    const unwrapped = unwrapInterceptorValue(value, this.type) ?? null;
    return { type: this.type, name: this.name, value: unwrapped === null ? null : this.decodeUnwrapped(unwrapped) };
  }

  protected abstract decodeUnwrapped(value: unknown): unknown;

  protected decodeByType(value: unknown): unknown {
    return decodeSwiftValue(value, runtimeBaseType(value, this.baseType), this.settings);
  }

  protected requiredConstants(example: string): Record<string, number> {
    const constants = this.settings.decoderOptions?.constants;
    if (!constants) throw new Error(`decoder '${this.settings.decoder}' needs its constants, e.g. ${example}`);
    return constants;
  }
}
