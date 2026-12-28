import { formatBytes } from "../bytes";
import { BaseDecoder } from "./baseDecoder";
import type { DecodeSettings } from "./framework/decoderTypes";

// As text or as hex, as `byteFormat` says. Only for the registries and the rules: a hook file can't name it.
export class BytesDecoder extends BaseDecoder {
  static override readonly decoderName = "bytes";
  static override readonly isShared = true;
  override readonly returnsEventValue = true;

  override fits(): boolean {
    return this.converter.can("bytes");
  }

  decode(value: unknown, settings: DecodeSettings): string {
    const [bytes, hasMore] = this.converter.toBytes(value, settings);
    return formatBytes(bytes, settings.byteFormat, hasMore);
  }
}
