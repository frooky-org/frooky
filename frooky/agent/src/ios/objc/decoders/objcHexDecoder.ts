import { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { toHex } from "../../../shared/bytes";
import { objectBytes } from "./objcObjectValues";

export class ObjcHexDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcHexDecoder";
  override readonly description =
    "Decodes the bytes of an NSData (or the UTF-8 of an NSString or another object's `-description`) as hex, up to `maxLength` bytes.";

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    const [bytes, truncated] = objectBytes(value, this.settings.maxLength);
    return { type: this.type, name: this.name, value: toHex(bytes) + (truncated ? "..." : "") };
  }
}
