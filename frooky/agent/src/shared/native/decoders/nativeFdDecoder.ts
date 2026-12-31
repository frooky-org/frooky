import type { SystemConstants } from "../../decoders/framework/constantNames";
import { decodeFd } from "./helpers/fileDescriptors";
import { NativeDecoder } from "./nativeDecoder";
import type { NativeDecoderResolver } from "./framework/nativeDecoderResolver";

// An open file or socket of the process, by asking the system.
export class FdDecoder extends NativeDecoder {
  static override readonly decoderName = "fd";
  override readonly returnsEventValue = true;
  private readonly constants: SystemConstants | undefined = (this.context.resolver as NativeDecoderResolver).types.registry.constants;

  override fits(): boolean {
    return this.converter.can("bitCount");
  }

  decode(fd: NativePointer): unknown {
    // Throws for an NSNumber that is no integer.
    this.converter.bitCountOf(fd);
    // A `uintptr_t` can be text.
    return decodeFd(Number(this.converter.toNumber(fd)), this.constants);
  }
}
