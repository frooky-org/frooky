import { BaseDecoder } from "./baseDecoder";
import type { DecodeSettings } from "./framework/decoderTypes";
import { allBytes } from "./framework/valueConverter";

// The SHA-256 as text alone, for a field that is called `sha256` already. Only for the registries: a hook file can't name it.
export class ChecksumDecoder extends BaseDecoder {
  static override readonly decoderName: string = "checksum";
  override readonly returnsEventValue = true;

  override fits(): boolean {
    this.converter.requireLength();
    return this.converter.can("bytes", "isText");
  }

  decode(value: unknown, settings: DecodeSettings): unknown {
    return this.checksumOf(value, settings);
  }

  protected checksumOf(value: unknown, settings: DecodeSettings): string {
    return Checksum.compute("sha256", allBytes(this.converter, value, settings).slice().buffer);
  }
}
