import { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { isTaggedPointer } from "./objcClassInfo";
import { objectIdentity, ObjcObjectDecoder } from "./objcObjectDecoder";

export class ObjcHashCodeDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcHashCodeDecoder";
  override readonly description = "Decodes an object as its class, with a hash of its address as `hashCode`, the `hashCode` of the events about it.";

  private readonly valueDecoder = new ObjcObjectDecoder(this.decodable);

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    if (isTaggedPointer(value)) return this.valueDecoder.decode(value);
    return { type: this.type, name: this.name, ...objectIdentity(value) };
  }
}
