import { BaseDecoder } from "./baseDecoder";
import { constantsOf, decodeBitmask } from "./framework/constantNames";

export class BitmaskDecoder extends BaseDecoder {
  static override readonly decoderName = "bitmask";
  override readonly returnsEventValue = true;
  private readonly constants = this.fits() ? constantsOf(this.context, true, "decoder: { bitmask: { O_CREAT: 0x40 } }") : { constants: {} };

  override fits(): boolean {
    return this.converter.can("bits") && this.converter.can("bitCount");
  }

  decode(value: unknown): string[] {
    return decodeBitmask(this.converter.toBits(value), this.constants, this.converter.bitCountOf(value));
  }
}
