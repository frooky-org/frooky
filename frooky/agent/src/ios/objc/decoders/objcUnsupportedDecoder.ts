import { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";

// For unions, bit fields, vectors and C++ classes passed by value, and for the arguments after them, whose registers frooky doesn't know.
export class ObjcUnsupportedDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcUnsupportedDecoder";
  override readonly description = "Used for values frooky can't decode, e.g. a union passed by value.";

  decode(): DecodedValue {
    return { type: this.type, name: this.name, value: `[${this.type} not decoded]` };
  }
}
