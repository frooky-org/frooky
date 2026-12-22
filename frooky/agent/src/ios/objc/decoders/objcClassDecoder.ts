import ObjC from "frida-objc-bridge";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";

export class ObjcClassDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcClassDecoder";
  override readonly description = "Decodes a class (`Class`) as its name.";

  decode(value: NativePointer): DecodedValue {
    return { type: this.type, name: this.name, value: value.isNull() ? null : ObjC.api.class_getName(value).readUtf8String() };
  }
}
