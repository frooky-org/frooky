import { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { base64ReadLimit, bytesToString, decodeBase64Value } from "../../../shared/bytes";
import { objectBytes } from "./objcObjectValues";

export class ObjcBase64Decoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcBase64Decoder";
  override readonly description =
    "Base64-decodes an NSString (or the text in an NSData), as text if the bytes are printable text, otherwise as hex, up to `maxLength` bytes.";

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    const { maxLength } = this.settings;
    const [bytes, truncated] = objectBytes(value, base64ReadLimit(maxLength));
    return { type: this.type, name: this.name, value: decodeBase64Value(bytesToString(bytes), maxLength, truncated) };
  }
}
