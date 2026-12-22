import type Java from "frida-java-bridge";
import { RecursiveDecoder } from "../../../shared/decoders/recursiveDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { DEFAULT_DECODER_SETTINGS } from "../../../shared/defaultValues";
import { JavaGetterDecoder } from "./javaGetterDecoder";
import { JavaBitmaskDecoder } from "./javaBitmaskDecoder";
import { borrowAs } from "./javaValues";

let flagsDecoder: JavaBitmaskDecoder | undefined;
function getFlagsDecoder(): JavaBitmaskDecoder {
  return (flagsDecoder ??= new JavaBitmaskDecoder({
    type: "int",
    settings: { ...DEFAULT_DECODER_SETTINGS, decoderOptions: { class: "android.content.Intent", fields: "FLAG_*" } },
  }));
}

export class JavaIntentDecoder extends RecursiveDecoder<Java.Wrapper> {
  readonly decoderName = "JavaIntentDecoder";
  override readonly description =
    "Decodes an `android.content.Intent`: its getters (action, data, component, extras, ...) and its flags as `FLAG_*` names.";

  private readonly getterDecoder = new JavaGetterDecoder(
    { type: "android.content.Intent", settings: this.settings },
    { className: "android.content.Intent" },
  );

  protected decodeRecursive(value: Java.Wrapper): DecodedValue {
    const intent = borrowAs(value, "android.content.Intent");

    const properties = this.getterDecoder.decode(intent).value as DecodedValue[];

    const flags = properties.find((property) => property.name === "flags");
    if (flags) {
      flags.value = getFlagsDecoder().decode(flags.value).value;
    }

    return {
      type: "android.content.Intent",
      name: this.name,
      value: properties,
    };
  }
}
