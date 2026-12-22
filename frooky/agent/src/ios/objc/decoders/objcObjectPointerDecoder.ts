import { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { decodeObject } from "./objcObjectDecoder";

export class ObjcObjectPointerDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcObjectPointerDecoder";
  override readonly description = "Decodes the object a pointer points to, e.g. the `NSError` of an `NSError **` out parameter.";

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    const object = value.readPointer();
    return { type: this.type, name: this.name, value: object.isNull() ? null : decodeObject(object, this.settings) };
  }
}
