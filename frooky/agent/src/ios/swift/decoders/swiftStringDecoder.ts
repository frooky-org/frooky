import { truncateUtf8String } from "../../../shared/bytes";
import { dataOf, decodeData, extractSwiftText } from "./swiftTextAndData";
import { decodeSwiftValue } from "./swiftValueDecoder";
import { UnwrappedSwiftDecoder } from "./unwrappedSwiftDecoder";

export class SwiftStringDecoder extends UnwrappedSwiftDecoder {
  readonly decoderName = "SwiftStringDecoder";
  override readonly description = "Decodes a `Swift.String`, `Swift.Character` or runtime `Foundation.Data` as text, up to `maxLength` bytes.";

  protected decodeUnwrapped(value: unknown): unknown {
    const { maxLength } = this.settings;
    const data = dataOf(value);
    if (data) return decodeData(data, maxLength, "string");
    const text = extractSwiftText(value, this.baseType);
    if (text !== undefined) return truncateUtf8String(text, maxLength);
    const decoded = decodeSwiftValue(value, this.baseType, this.settings);
    if (decoded === null) return null;
    return truncateUtf8String(typeof decoded === "object" ? JSON.stringify(decoded) : String(decoded), maxLength);
  }
}

export class SwiftDataStringDecoder extends UnwrappedSwiftDecoder {
  readonly decoderName = "SwiftDataStringDecoder";
  override readonly description = "Decodes a `Foundation.Data` (or `Optional<Foundation.Data>`) as UTF-8 text, up to `maxLength` bytes.";

  protected decodeUnwrapped(value: unknown): unknown {
    const data = dataOf(value);
    return data ? decodeData(data, this.settings.maxLength, "string") : String(value);
  }
}
