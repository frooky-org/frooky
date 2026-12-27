import { textWithMark } from "../../../shared/decoders/framework/decodedText";
import type { DecodeSettings, DecoderContext } from "../../../shared/decoders/framework/decoderTypes";
import { MapDecoder } from "../../../shared/decoders/elementsDecoder";
import type { SwiftHookValue } from "./helpers/swiftValues";
import { SwiftDecoder } from "./swiftDecoder";

// An enum by the name of its case or, if this one has a payload, by both. The rules choose it.
export class EnumCaseDecoder extends SwiftDecoder {
  override readonly returnsEventValue = true;
  private readonly nameAndPayload: MapDecoder;

  constructor(context: DecoderContext<any>) {
    super(context);
    this.nameAndPayload = new MapDecoder(context);
  }

  decode(value: SwiftHookValue, settings: DecodeSettings): unknown {
    const name = this.converter.toText(value, settings);
    return name ? textWithMark(name) : this.nameAndPayload.decode(value, settings);
  }
}
