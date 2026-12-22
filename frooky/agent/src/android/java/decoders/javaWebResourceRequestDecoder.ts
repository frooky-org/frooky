import type Java from "frida-java-bridge";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { RecursiveDecoder } from "../../../shared/decoders/recursiveDecoder";
import type { DecoderSettings } from "../../../shared/frookySettings";
import { decodeGetterValues } from "./decodeGetterValues";

// The implementation class belongs to the WebView package, so the getters of the interface are called.
export class JavaWebResourceRequestDecoder extends RecursiveDecoder<Java.Wrapper> {
  readonly decoderName = "JavaWebResourceRequestDecoder";
  override readonly description = "Decodes an `android.webkit.WebResourceRequest`: URL, method, request headers and its is*/has* flags.";

  protected decodeRecursive(value: Java.Wrapper, childSettings: DecoderSettings): DecodedValue {
    return {
      type: this.type,
      name: this.name,
      value: decodeGetterValues(value, childSettings, { className: "android.webkit.WebResourceRequest", prefixes: ["get", "is", "has"] }),
    };
  }
}
