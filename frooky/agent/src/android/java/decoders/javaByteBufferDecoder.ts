import type Java from "frida-java-bridge";
import { formatBytes } from "../../../shared/bytes";
import type { DecodeSettings } from "../../../shared/decoders/framework/decoderTypes";
import { JavaDecoder } from "./javaDecoder";

// The position and the limit say which bytes of the buffer a call uses, and `remaining` has these.
export class ByteBufferDecoder extends JavaDecoder {
  static override readonly types = ["java.nio.ByteBuffer"];

  decode(buffer: Java.Wrapper, settings: DecodeSettings) {
    const { position, limit, capacity, isDirect, isReadOnly } = this.callMethods(buffer, "position", "limit", "capacity", "isDirect", "isReadOnly");
    const [bytes, hasMore] = this.toBytes(buffer, settings);
    return { position, limit, capacity, direct: isDirect, readOnly: isReadOnly, remaining: formatBytes(bytes, settings.byteFormat, hasMore) };
  }
}
