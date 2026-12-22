import type Java from "frida-java-bridge";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { RecursiveDecoder } from "../../../shared/decoders/recursiveDecoder";
import type { DecoderSettings } from "../../../shared/frookySettings";
import type { JavaMethod } from "../jni";
import { inLocalFrame } from "../jni";
import { ElementDecoder } from "./javaReferences";
import { getKey, getValue } from "./javaMapDecoder";

export class JavaMapEntryDecoder extends RecursiveDecoder<Java.Wrapper> {
  readonly decoderName = "JavaMapEntryDecoder";
  override readonly description = "Decodes a `java.util.Map.Entry` into its key and value.";

  protected decodeRecursive(value: Java.Wrapper, childSettings: DecoderSettings): DecodedValue {
    const decodeNamed = (method: JavaMethod, name: string) =>
      inLocalFrame(() => new ElementDecoder(childSettings, name).decode(method.call(value.$h)));
    return {
      type: this.type,
      name: this.name,
      value: [decodeNamed(getKey, "key"), decodeNamed(getValue, "value")],
    };
  }
}
