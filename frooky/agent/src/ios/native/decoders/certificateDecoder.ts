import { formatBytes } from "../../../shared/bytes";
import { allBytes } from "../../../shared/decoders/decoders";
import type { DecoderFactory, TypeEntry } from "../../../shared/decoders/decoderTypes";
import { truncateString } from "../../../shared/utils";
import { dataBytes } from "../../objc/decoders/helpers/objcValues";
import { parseCertificate } from "./helpers/x509Certificate";

export const CERTIFICATE = "SecCertificateRef";

const functionOf = (name: string, returns: NativeFunctionReturnType, args: NativeFunctionArgumentType[]) =>
  new NativeFunction(Module.getGlobalExportByName(name), returns, args) as (...values: (NativePointer | number)[]) => any;

const createFunctions = () => ({
  typeIdOf: functionOf("CFGetTypeID", "ulong", ["pointer"]),
  certificateTypeId: Number(functionOf("SecCertificateGetTypeID", "ulong", [])()),
  release: functionOf("CFRelease", "void", ["pointer"]),
  copyData: functionOf("SecCertificateCopyData", "pointer", ["pointer"]),
});

let functions: ReturnType<typeof createFunctions> | undefined;

// Undefined in a process that hasn't loaded the Security framework.
function security(): ReturnType<typeof createFunctions> | undefined {
  if (!functions && Module.findGlobalExportByName("SecCertificateGetTypeID")) functions = createFunctions();
  return functions;
}

export function isCertificate(object: NativePointer): boolean {
  const api = security();
  return api !== undefined && Number(api.typeIdOf(object)) === api.certificateTypeId;
}

export const certificateBytes: NonNullable<TypeEntry<NativePointer>["bytes"]> = (certificate, limit) => {
  // Another object that is only declared as a certificate would crash the app.
  if (!isCertificate(certificate)) throw new Error("it is no certificate");
  const { copyData, release } = security()!;
  const data = copyData(certificate);
  try {
    return dataBytes(data, limit);
  } finally {
    release(data);
  }
};

export const certificate: DecoderFactory = ({ entry: { bytes }, settings: { maxLength, maxItems, maxBytesRead } }) =>
  bytes &&
  ((value) => {
    const der = allBytes(bytes, value, maxBytesRead);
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
  });
