import type Java from "frida-java-bridge";
import type { TypedValue } from "../../../shared/decoders/framework/decodedValue";
import type { Decode, DecodeSettings } from "../../../shared/decoders/framework/decoderTypes";
import { allBytes } from "../../../shared/decoders/framework/valueConverter";
import { wrapPrimitiveArray } from "../javaBridgeWorkarounds";
import { javaReference } from "../javaReference";
import { handleOf, useJavaClass } from "./helpers/javaValues";
import { JavaDecoder } from "./javaDecoder";

const CERTIFICATE = "java.security.cert.X509Certificate";
// Of Android. Without a name, the first provider that has a CertificateFactory is used, which can be one of the app.
const PROVIDER = "AndroidOpenSSL";

// Of its bytes, as DER or PEM.
export class CertificateDecoder extends JavaDecoder {
  override readonly returnsEventValue = true;
  private readonly decodeCertificate: Decode<any>;

  constructor(context: JavaDecoder["context"]) {
    super(context);
    const { slice: _, ...limits } = context.settings;
    this.decodeCertificate = context.resolver.decoderOf(CERTIFICATE, {}, limits);
  }

  override fits(): boolean {
    return this.converter.can("bytes");
  }

  decode(encoded: Java.Wrapper, settings: DecodeSettings): unknown {
    const bytes = javaReference(allBytes(this.converter, encoded, settings));
    const factory = useJavaClass("java.security.cert.CertificateFactory").getInstance("X.509", PROVIDER);
    const stream = useJavaClass("java.io.ByteArrayInputStream").$new(wrapPrimitiveArray(bytes, "[B"));
    try {
      const parsed = factory.generateCertificate(stream);
      try {
        return (this.decodeCertificate(handleOf(parsed)) as TypedValue).value;
      } finally {
        parsed.$dispose();
      }
    } finally {
      stream.$dispose();
      factory.$dispose();
    }
  }
}
