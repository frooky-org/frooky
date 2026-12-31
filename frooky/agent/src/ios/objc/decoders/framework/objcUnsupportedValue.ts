import type { Decodable } from "../../../../shared/decoders/framework/decodable";
import type { DecodedValue } from "../../../../shared/decoders/framework/decodedValue";
import type { ResolvedDecoder } from "../../../../shared/decoders/framework/decoderChain";

// For unions, bit fields, vectors and C++ classes passed by value, and for the arguments after them, whose registers frooky doesn't know.
export class ObjcUnsupportedValue implements ResolvedDecoder<NativePointer> {
  readonly decoderName = "unsupported";
  readonly isSliceable = false;
  readonly isTerminatedText = false;
  readonly countIn = undefined;
  readonly filterConstants = undefined;

  constructor(private readonly decodable: Decodable) {}

  get declaredType(): string {
    return this.decodable.type;
  }

  decode(): DecodedValue {
    const { type, name } = this.decodable;
    return { type, name, value: `[${type} not decoded]` };
  }
}
