import { base64ReadLimit, bytesToString, decodeBase64Value } from "../../../shared/bytes";
import { readDataOrStringBytes } from "./swiftTextAndData";
import { UnwrappedSwiftDecoder } from "./unwrappedSwiftDecoder";

export class SwiftBase64Decoder extends UnwrappedSwiftDecoder {
  readonly decoderName = "SwiftBase64Decoder";
  override readonly description =
    "Base64-decodes a `Swift.String` or `Foundation.Data`, as text if printable, otherwise as hex, up to `maxLength` bytes.";

  protected decodeUnwrapped(value: unknown): unknown {
    const { maxLength } = this.settings;
    const byteResult = readDataOrStringBytes(value, this.baseType, base64ReadLimit(maxLength));
    if (!byteResult) return this.decodeByType(value);
    const [bytes, truncated] = byteResult;
    return decodeBase64Value(bytesToString(bytes), maxLength, truncated);
  }
}
