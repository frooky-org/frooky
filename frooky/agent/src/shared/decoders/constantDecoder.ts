import { BaseDecoder } from "./baseDecoder";
import { constantsOf, decodeConstant } from "./framework/constantNames";

export class ConstantDecoder extends BaseDecoder {
  static override readonly decoderName = "constant";
  override readonly returnsEventValue = true;
  private readonly constants = this.fits() ? constantsOf(this.context, false, "decoder: { constant: { AF_INET: 2 } }").constants : {};

  override fits(): boolean {
    return this.converter.can("number");
  }

  decode(value: unknown): unknown {
    const { converter } = this;
    const number = converter.toNumber(value) as number | string | boolean;
    return decodeConstant(number, this.constants, converter.can("bits") ? () => converter.toBits(value) : undefined);
  }
}
