import { ChecksumDecoder } from "./checksumDecoder";
import type { DecodeSettings } from "./framework/decoderTypes";

// An object, as a text alone would look like a checksum that the app passed.
export class Sha256Decoder extends ChecksumDecoder {
  static override readonly decoderName = "sha256";

  override decode(value: unknown, settings: DecodeSettings): { sha256: string } {
    return { sha256: this.checksumOf(value, settings) };
  }
}
