import { BaseDecoder } from "./baseDecoder";
import { TypedValue } from "./framework/decodedValue";
import type { Decode, DecoderContext, Member } from "./framework/decoderTypes";

// Decodes one field in place of the object, e.g. the list that a read-only view of it wraps.
export class FieldDecoder extends BaseDecoder {
  static override readonly decoderName = "field";
  override readonly returnsEventValue = true;
  private readonly field: Member<any> | undefined;
  private readonly decodeField: Decode<any> | undefined;

  constructor(context: DecoderContext<any>) {
    super(context);
    const { forType, options, resolver, settings } = context;
    this.field = resolver
      .converterOf(forType, settings)
      .fields()
      .find(({ name }) => name === options);
    this.decodeField = this.field && resolver.decoderOf(this.field.type, {}, settings);
  }

  override fits(): boolean {
    return this.field !== undefined;
  }

  decode(object: unknown): unknown {
    return this.context.resolver.freeingReferences(() => {
      const decoded = this.decodeField!(this.field!.read(object));
      return decoded instanceof TypedValue ? decoded.value : decoded;
    });
  }
}
