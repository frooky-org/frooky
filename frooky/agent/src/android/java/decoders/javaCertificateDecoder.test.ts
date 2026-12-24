import Java from "frida-java-bridge";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../shared/defaultValues";
import type { DecoderSettings } from "../../../shared/frookySettings";
import type { InputTypes } from "../../../shared/inputParsing/inputTypes";
import { readTypes } from "../../../shared/inputParsing/inputTypes";
import { JavaDecoderResolver } from "./javaDecoderResolver";

type TestSettings = Partial<DecoderSettings> & { types?: InputTypes };

function valueOf(type: string, value: unknown, { types, ...settings }: TestSettings = {}): any {
  const settingsByType = types && readTypes(types).settings;
  const decoder = new JavaDecoderResolver({ type, settingsByType, settings: { ...DEFAULT_BASE_DECODER_SETTINGS, ...settings } }).resolveDecoder();
  return decoder.decode(value, settings.slice).value;
}

const javaBytes = (...bytes: number[]) => Java.array("byte", bytes) as unknown as Java.Wrapper;

// Self-signed EC certificate for tests, created with:
// openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj "/CN=frooky.test/O=frooky" \
//   -set_serial 0x1a2b3c -days 3650 -addext "subjectAltName=DNS:frooky.test,IP:10.0.0.1"
const TEST_CERTIFICATE_DER_BASE64 =
  "MIIBsTCCAVagAwIBAgIDGis8MAoGCCqGSM49BAMCMCcxFDASBgNVBAMMC2Zyb29reS50ZXN0MQ8wDQYDVQQKDAZmcm9va3kwHhcNMjYwOTMwMjMyOTM5WhcNMzYwOTI3MjMyOTM5WjAnMRQwEgYDVQQDDAtmcm9va3kudGVzdDEPMA0GA1UECgwGZnJvb2t5MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEpFzAKoJhcZDvt7XMFPRxdudy+81ActtlhrX7S9f6mFO1wPC/W+TnvWPtSMhw1mzazvHy1mnmGgwBdn/sfSNnS6NxMG8wHQYDVR0OBBYEFAVwlB8QlyhT1K+Rrrl0hDYegPIhMB8GA1UdIwQYMBaAFAVwlB8QlyhT1K+Rrrl0hDYegPIhMA8GA1UdEwEB/wQFMAMBAf8wHAYDVR0RBBUwE4ILZnJvb2t5LnRlc3SHBAoAAAEwCgYIKoZIzj0EAwIDSQAwRgIhANl5Ep1XzrwVP0rMwFpOSZwzekEXJWUdRKW+ORg8qEdhAiEAuAYXf5t4q4VETLQ3dlkxlrH2+1ACm928M5Fi2C+o/Ww=";

const TEST_CERTIFICATE_SHA256 = "53d38f26714c02ee455115c7b4c610e8978e0b70865039bac08a1e007d4a14cd";

describe("bytes as a certificate", () => {
  const as = { as: "java.security.cert.X509Certificate" };
  const der = Java.use("android.util.Base64").decode(TEST_CERTIFICATE_DER_BASE64, 0);
  const pem = `-----BEGIN CERTIFICATE-----\n${TEST_CERTIFICATE_DER_BASE64}\n-----END CERTIFICATE-----\n`;
  const inside = (before: number[], after: number[]) => {
    const stream = Java.use("java.io.ByteArrayOutputStream").$new();
    for (const part of [javaBytes(...before), der, javaBytes(...after)]) stream.write(part, 0, part.length);
    return stream.toByteArray();
  };

  it("are shown by its fields, from an array, a buffer or a PEM text, also in a list and in an Object", () => {
    const fields = valueOf("[B", der, { decoder: as });
    expect(fields).toMatchObject({ subject: "O=frooky, CN=frooky.test", sha256: TEST_CERTIFICATE_SHA256 });
    expect(valueOf("java.nio.ByteBuffer", Java.use("java.nio.ByteBuffer").wrap(der), { decoder: as })).toEqual(fields);
    expect(valueOf("java.lang.String", pem, { decoder: as })).toEqual(fields);
    const list = Java.use("java.util.ArrayList").$new();
    list.add(der);
    expect(valueOf("java.util.List", list, { decoder: as })).toEqual([{ type: "[B", value: fields }]);
    expect(valueOf("java.lang.Object", Java.cast(der.$h, Java.use("java.lang.Object")), { decoder: as })).toEqual(fields);
  });

  it("can be a part of an array", () => {
    const slice = { offset: 3, length: der.length };
    expect(valueOf("[B", inside([1, 2, 3], [4]), { slice, decoder: as })).toMatchObject({ sha256: TEST_CERTIFICATE_SHA256 });
  });

  it("are shown as without the decoder if they aren't one", () => {
    expect(valueOf("[B", javaBytes(0, 1), { decoder: as })).toBe("0x0001");
  });

  it("are shown as without the decoder if they have more than 1 MB, of which a slice can still be one", () => {
    const large = Java.use("java.util.Arrays")
      .copyOf.overload("[B", "int")
      .call(Java.use("java.util.Arrays"), der, 1024 * 1024 + 1);
    expect(valueOf("[B", large, { decoder: as, maxLength: 2 })).toBe("0x3082...");
    expect(valueOf("[B", large, { slice: { length: der.length }, decoder: as })).toMatchObject({ sha256: TEST_CERTIFICATE_SHA256 });
  });

  it("are shown as the hook file says for the class", () => {
    const types: InputTypes = { "java.security.cert.X509Certificate": { decoder: { call: ["getVersion"] } } };
    expect(valueOf("[B", der, { types, decoder: as })).toEqual({ getVersion: 3 });
  });
});
