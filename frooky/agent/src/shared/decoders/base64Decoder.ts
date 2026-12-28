import { base64ReadLimit, bytesToString, decodeBase64Value } from "../bytes";
import { BaseDecoder } from "./baseDecoder";
import type { DecodeSettings } from "./framework/decoderTypes";

export class Base64Decoder extends BaseDecoder {
  static override readonly decoderName = "base64";
  override readonly returnsEventValue = true;
  private readonly readsText = this.converter.can("text") && (this.context.defaultDecoder() === "string" || !this.converter.can("bytes"));

  override fits(): boolean {
    return !this.converter.can("number") && this.converter.can("text", "bytes");
  }

  decode(value: unknown, settings: DecodeSettings): string {
    const limit = { ...settings, maxLength: base64ReadLimit(settings.maxLength) };
    if (this.readsText) {
      const [encoded, hasMore] = this.converter.toText(value, limit) ?? ["", false];
      return decodeBase64Value(encoded, settings.maxLength, hasMore);
    }
    const [encoded, hasMore] = this.converter.toBytes(value, limit);
    return decodeBase64Value(bytesToString(encoded), settings.maxLength, hasMore);
  }
}
