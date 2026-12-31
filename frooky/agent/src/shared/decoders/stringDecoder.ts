import { BaseDecoder } from "./baseDecoder";
import { countText, textWithMark } from "./framework/decodedText";
import type { DecodeSettings } from "./framework/decoderTypes";

export class StringDecoder extends BaseDecoder {
  static override readonly decoderName = "string";
  static override readonly isShared = true;
  override readonly returnsEventValue = true;

  override fits(): boolean {
    if (!this.converter.can("text")) this.converter.requireLength();
    return this.converter.can("text", "bytes");
  }

  decode(value: unknown, settings: DecodeSettings): unknown {
    const text = this.converter.toText(value, settings);
    // Most texts of a list are short.
    return text && (text[1] ? textWithMark(text) : countText(text[0]));
  }
}
