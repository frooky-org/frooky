import { textWithMark } from "../../decoders/framework/decodedText";
import type { DecodeSettings } from "../../decoders/framework/decoderTypes";
import { NativeDecoder } from "./nativeDecoder";
import type { NativeValueConverter } from "./framework/nativeValueConverter";

// Memory as UTF-16, whatever its type is.
export class Utf16Decoder extends NativeDecoder {
  static override readonly decoderName = "utf16";
  declare protected readonly converter: NativeValueConverter;

  override fits(): boolean {
    return this.converter.can("utf16");
  }

  decode(pointer: NativePointer, settings: DecodeSettings): string {
    return textWithMark(this.converter.toUtf16Text(pointer, settings));
  }
}
