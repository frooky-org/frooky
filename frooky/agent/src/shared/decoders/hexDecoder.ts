import { toHex } from "../bytes";
import { BaseDecoder } from "./baseDecoder";
import type { DecodeSettings } from "./framework/decoderTypes";

// The bytes of a value, or the bits of a number.
export class HexDecoder extends BaseDecoder {
  static override readonly decoderName = "hex";
  override readonly returnsEventValue = true;
  private readonly hasBytes = this.converter.can("bytes");

  override fits(): boolean {
    if (!this.hasBytes) this.converter.requireLength();
    return this.converter.can("bytes", "bits");
  }

  decode(value: unknown, settings: DecodeSettings): string {
    if (!this.hasBytes) return `0x${this.converter.toBits(value).toString(16)}`;
    const [bytes, hasMore] = this.converter.toBytes(value, settings);
    return toHex(bytes) + (hasMore ? "..." : "");
  }
}
