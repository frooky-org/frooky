import { BaseDecoder } from "./baseDecoder";

// The address of a pointer, or the class and the id of an object. Only for the registries, the rules and the generated tables.
export class ReferenceDecoder extends BaseDecoder {
  static override readonly decoderName = "reference";
  static override readonly isShared = true;
  override readonly returnsEventValue = true;

  override fits(): boolean {
    return this.converter.can("reference");
  }

  decode(value: unknown): unknown {
    return this.converter.toReference(value);
  }
}
