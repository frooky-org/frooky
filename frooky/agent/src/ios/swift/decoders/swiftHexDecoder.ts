import { toHex } from "../../../shared/bytes";
import { floatSizeForValue, integerInfoForValue, unsignedBitsOfNumber } from "./swiftNumbers";
import { readDataOrStringBytes } from "./swiftTextAndData";
import { UnwrappedSwiftDecoder } from "./unwrappedSwiftDecoder";

export class SwiftHexDecoder extends UnwrappedSwiftDecoder {
  readonly decoderName = "SwiftHexDecoder";
  override readonly description = "Decodes a `Foundation.Data`, `Swift.String` or number as hex, up to `maxLength` bytes.";

  protected decodeUnwrapped(value: unknown): unknown {
    const byteResult = readDataOrStringBytes(value, this.baseType, this.settings.maxLength);
    if (byteResult) {
      const [bytes, truncated] = byteResult;
      return toHex(bytes) + (truncated ? "..." : "");
    }
    const bits = this.integerBits(value) ?? this.floatBits(value);
    return bits ? "0x" + bits.toString(16) : this.decodeByType(value);
  }

  private integerBits(value: unknown): UInt64 | undefined {
    const info = integerInfoForValue(value, this.baseType);
    return info && unsignedBitsOfNumber(value, info.size);
  }

  private floatBits(value: unknown): UInt64 | undefined {
    const size = floatSizeForValue(value, this.baseType);
    return size ? unsignedBitsOfNumber(value, size, true) : undefined;
  }
}
