import type { ValueReaders } from "../../../../shared/decoders/framework/valueConverter";
import { dataBytes } from "./objcValues";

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

export const certificateBytes: NonNullable<ValueReaders<NativePointer>["bytes"]> = (certificate, limit) => {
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
