import type Java from "frida-java-bridge";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { inLocalFrame, JavaField, JavaMethod } from "../jni";
import { chosenProviderName, ConstantNames } from "./cryptoEngines";
import { stringOrNull } from "./javaReferences";
import { decodeFields } from "./javaValues";

const SIGNATURE = "java.security.Signature";
const stateField = new JavaField<number>(SIGNATURE, "state", "int32");
const providerField = new JavaField(SIGNATURE, "provider");
const getAlgorithm = new JavaMethod(SIGNATURE, "getAlgorithm", "()Ljava/lang/String;");
const states = new ConstantNames(SIGNATURE, ["UNINITIALIZED", "SIGN", "VERIFY"]);

// See cryptoEngines.ts for why the provider is read from the field.
export class JavaSignatureDecoder extends Decoder<Java.Wrapper> {
  readonly decoderName = "JavaSignatureDecoder";
  override readonly description =
    "Decodes a `java.security.Signature`: algorithm, state (`SIGN`, `VERIFY`, ...) and provider, without choosing a provider.";

  decode(value: Java.Wrapper): DecodedValue {
    if (value == null) return { type: this.type, name: this.name, value: null };
    const signature: NativePointer = value.$h;
    return {
      type: this.type,
      name: this.name,
      value: inLocalFrame(() =>
        decodeFields(this.type, {
          algorithm: () => stringOrNull(getAlgorithm.call(signature)),
          state: () => states.nameOf(stateField.read(signature)),
          provider: () => chosenProviderName(signature, providerField),
        }),
      ),
    };
  }
}
