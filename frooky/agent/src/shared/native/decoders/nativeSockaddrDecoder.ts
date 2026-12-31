import type { DecodeSettings, DecoderContext } from "../../decoders/framework/decoderTypes";
import { formatSockaddr, SOCKADDR_SIZE, sockaddrSize } from "./helpers/fileDescriptors";
import { NativeDecoder } from "./nativeDecoder";
import type { NativeValueConverter } from "./framework/nativeValueConverter";

// The generated tables name it for the structs of each platform. A hook file can't.
export class SockaddrDecoder extends NativeDecoder {
  static override readonly decoderName = "sockaddr";
  declare protected readonly converter: NativeValueConverter;

  constructor(context: DecoderContext<any>) {
    super(context);
    if (context.settings.slice?.offset !== undefined) throw new Error("a socket address has no 'slice.offset'");
  }

  // Any memory of C, also without a length. The bytes of an object, e.g. of a CFDataRef, aren't at its address.
  override fits(): boolean {
    return this.converter.can("utf16") && !this.converter.can("identity");
  }

  decode(address: NativePointer, { slice }: DecodeSettings): unknown {
    return formatSockaddr(address, Math.min(slice?.length ?? sockaddrSize(address), SOCKADDR_SIZE));
  }
}
