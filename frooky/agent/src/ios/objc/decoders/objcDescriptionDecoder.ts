import { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { formatBytes } from "../../../shared/bytes";
import { classInfo } from "./objcClassInfo";
import { description, nsDataBytes } from "./objcObjectValues";

export class ObjcDescriptionDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcDescriptionDecoder";
  override readonly description =
    "Decodes an `NSData` as UTF-8 text and any other object as its `-description`, up to `maxLength` bytes or characters.";

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    if (classInfo(value)?.family === "data") {
      const [bytes, truncated] = nsDataBytes(value, this.settings.maxLength);
      return { type: this.type, name: this.name, value: formatBytes(bytes, "string", truncated) };
    }
    return { type: this.type, name: this.name, value: description(value, this.settings.maxLength) };
  }
}
