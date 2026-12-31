import { BaseDecoder } from "./baseDecoder";
import { constantsOf, decodeConstant } from "./framework/constantNames";

export class ConstantDecoder extends BaseDecoder {
  static override readonly decoderName = "constant";
  override readonly returnsEventValue = true;
  private readonly constants = this.fits() ? constantsOf(this.context, false, "decoder: { constant: { AF_INET: 2 } }").constants : {};

  override fits(): boolean {
    return this.converter.can("bitCount");
  }

  decode(value: unknown): unknown {
    const { converter } = this;
    const size = converter.bitCountOf(value);
    const shown = converter.toNumber(value) as number | string | boolean;
    // Only a `char` of Java is text with so few bits. Its constants are numbers too.
    if (typeof shown !== "string" || size > 32) return decodeConstant(shown, this.constants, size);
    const name = decodeConstant(converter.toBits(value).toNumber(), this.constants, size);
    return typeof name === "string" ? name : shown;
  }
}
