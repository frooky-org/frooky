import type { TypedValue } from "../../../shared/decoders/decodedValue";
import type { DecoderFactory } from "../../../shared/decoders/decoderTypes";
import { wrapPrimitiveArray } from "../javaBridgeWorkarounds";
import { handleOf, useJavaClass } from "./javaValues";

const CERTIFICATE = "java.security.cert.Certificate";

export const certificate: DecoderFactory = ({ type, resolver, settings }) => {
  if (type !== "[B") return undefined;
  const decode = resolver.decoderOf(CERTIFICATE, {}, settings);
  return (bytes) => {
    const factory = useJavaClass("java.security.cert.CertificateFactory").getInstance("X.509");
    const stream = useJavaClass("java.io.ByteArrayInputStream").$new(bytes instanceof NativePointer ? wrapPrimitiveArray(bytes, "[B") : bytes);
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
  };
};
