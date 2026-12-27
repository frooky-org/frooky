import type { DecodeSettings, DecoderContext } from "../../decoders/framework/decoderTypes";
import { expansionLimit } from "../../decoders/framework/expansionLimit";
import { NativeDecoder } from "./nativeDecoder";
import type { NativeValueConverter } from "./framework/nativeValueConverter";

// A list of pointers that ends with NULL, e.g. the `argv` of execve().
export class NullTerminatedArrayDecoder extends NativeDecoder {
  static override readonly decoderName = "nullTerminatedArray";
  override readonly returnsEventValue = true;
  declare protected readonly converter: NativeValueConverter;

  constructor(context: DecoderContext<any>) {
    super(context);
    if (context.settings.slice?.length !== undefined) throw new Error("it ends at NULL, so it has no 'slice.length'");
  }

  override fits(): boolean {
    return this.converter.can("listUpToNull");
  }

  decode(pointer: NativePointer, settings: DecodeSettings): unknown {
    const marker = expansionLimit(settings);
    if (marker !== null) return marker;
    const elements: unknown[] = [];
    const hasMore = this.converter.toNullTerminatedList(pointer, settings, (element, type) => elements.push(this.innerValues.decode(element, type)));
    if (hasMore) elements.push(`[truncated at ${settings.maxItems}]`);
    return elements;
  }
}
