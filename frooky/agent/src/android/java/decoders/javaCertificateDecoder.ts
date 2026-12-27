import type { TypedValue } from "../../../shared/decoders/decodedValue";
import { allBytes } from "../../../shared/decoders/decoders";
import type { DecoderFactory } from "../../../shared/decoders/decoderTypes";
import { wrapPrimitiveArray } from "../javaBridgeWorkarounds";
import { javaReference } from "../javaReference";
import { inLocalFrame } from "../jni";
import { handleOf, useJavaClass } from "./helpers/javaValues";

const CERTIFICATE = "java.security.cert.X509Certificate";
// Of Android. Without a name, the first provider that has a CertificateFactory is used, which can be one of the app.
const PROVIDER = "AndroidOpenSSL";

// Of its bytes, as DER or PEM.
export const certificate: DecoderFactory = ({ entry: { bytes }, resolver, settings }) => {
  if (!bytes) return undefined;
  const { slice: _, ...limits } = settings;
  const decode = resolver.decoderOf(CERTIFICATE, {}, limits);
  return (value) =>
    inLocalFrame(() => {
      const encoded = javaReference(allBytes(bytes, value, settings.maxBytesRead));
      const factory = useJavaClass("java.security.cert.CertificateFactory").getInstance("X.509", PROVIDER);
      const stream = useJavaClass("java.io.ByteArrayInputStream").$new(wrapPrimitiveArray(encoded, "[B"));
      try {
        const parsed = factory.generateCertificate(stream);
        try {
          return (decode(handleOf(parsed)) as TypedValue).value;
        } finally {
          parsed.$dispose();
        }
      } finally {
        stream.$dispose();
        factory.$dispose();
      }
    });
};
