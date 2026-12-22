import ObjC from "frida-objc-bridge";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";

export class ObjcSelectorDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcSelectorDecoder";
  override readonly description = "Decodes a selector (`SEL`) as its name, e.g. `setObject:forKey:`.";

  decode(value: NativePointer): DecodedValue {
    return { type: this.type, name: this.name, value: value.isNull() ? null : ObjC.selectorAsString(value) };
  }
}
