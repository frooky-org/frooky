import { BaseDecoder } from "./baseDecoder";
import type { DecodeSettings } from "./framework/decoderTypes";
import { allBytes } from "./framework/valueConverter";

export class Sha256Decoder extends BaseDecoder {
  static override readonly decoderName = "sha256";
  override readonly returnsEventValue = true;

  override fits(): boolean {
    this.converter.requireLength();
    return this.converter.can("bytes", "isText");
  }

  decode(value: unknown, settings: DecodeSettings): string {
    return Checksum.compute("sha256", allBytes(this.converter, value, settings).slice().buffer);
  }
}
