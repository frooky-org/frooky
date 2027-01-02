import { BaseDecoder } from "./baseDecoder";
import type { DecoderContext } from "./framework/decoderTypes";

// The address of a pointer, or the class and the id of an object. Only for the registries, the rules and the generated tables.
export class ReferenceDecoder extends BaseDecoder {
  static override readonly decoderName = "reference";
  static override readonly isShared = true;
  override readonly returnsEventValue = true;
  override readonly returnsClassAndId = !this.converter.can("reference");

  constructor(context: DecoderContext<any>) {
    super(context);
    const { defaultDecoder, resolver, settings } = context;
    if (settings.slice && settings.slice.length === undefined && defaultDecoder() === "reference") {
      resolver.warnOnce(
        `The 'slice' of ${resolver.describe(this.type)} has no effect without a 'length', as its type doesn't say how much it points to`,
      );
    }
  }

  override fits(): boolean {
    return this.converter.can("reference", "classAndId");
  }

  decode(value: unknown): unknown {
    return this.converter.toReference(value);
  }
}
