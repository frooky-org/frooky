import { BaseDecoder } from "./baseDecoder";

// A number or a boolean. Only for the registries and the rules: a hook file can't name it.
export class PrimitiveDecoder extends BaseDecoder {
  static override readonly decoderName = "primitive";
  static override readonly isShared = true;
  override readonly returnsEventValue = true;

  override fits(): boolean {
    return this.converter.can("number");
  }

  decode(value: unknown): unknown {
    return this.converter.toNumber(value);
  }
}
