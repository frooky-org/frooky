import type ObjC from "frida-objc-bridge";
import { formatBytes } from "../../../shared/bytes";
import type { DecodeSettings } from "../../../shared/decoders/framework/decoderTypes";
import { allBytes } from "../../../shared/decoders/framework/valueConverter";
import { truncateString } from "../../../shared/utils";
import { parseCertificate } from "../../native/decoders/helpers/x509Certificate";
import { CERTIFICATE } from "./helpers/certificates";
import { ObjcDecoder } from "./objcDecoder";

// iOS has no function for most of the fields, so they are parsed from the bytes.
export class CertificateDecoder extends ObjcDecoder {
  static override readonly types = [CERTIFICATE];
  override readonly returnsEventValue = true;

  decode(certificate: ObjC.Object, settings: DecodeSettings) {
    const { maxLength, maxItems } = settings;
    const der = allBytes(this.converter, certificate.handle, settings);
    const { subject, issuer, publicKey, subjectAlternativeNames: names, ...fields } = parseCertificate(der);
    const { algorithm, encoded } = publicKey;
    return {
      subject: truncateString(subject, maxLength),
      issuer: truncateString(issuer, maxLength),
      ...fields,
      publicKey: { algorithm, format: "X.509", encoded: formatBytes(encoded.subarray(0, maxLength), "hex", encoded.length > maxLength) },
      subjectAlternativeNames: names && names.length > maxItems ? [...names.slice(0, maxItems), `[truncated at ${maxItems}]`] : names,
      sha256: Checksum.compute("sha256", der.slice().buffer),
    };
  }
}
