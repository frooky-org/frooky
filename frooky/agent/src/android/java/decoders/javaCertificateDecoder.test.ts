import Java from "frida-java-bridge";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../shared/defaultValues";
import type { DecoderSettings } from "../../../shared/frookySettings";
import type { InputTypes } from "../../../shared/input/inputTypes";
import { readTypes } from "../../../shared/input/inputTypes";
import { JavaDecoderResolver } from "./framework/javaDecoderResolver";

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

// Java.registerClass() writes a file, for which an app needs a folder of its own, and it changes the class loader.
function registerTestClass(spec: Java.ClassSpec): Java.Wrapper {
  const { loader } = Java.classFactory;
  Java.classFactory.cacheDir = `/data/data/${Java.use("android.app.ActivityThread").currentPackageName()}/cache`;
  const testClass = Java.registerClass(spec);
  (Java.classFactory as { loader: Java.Wrapper | null }).loader = loader;
  return testClass;
}

describe("the certificate in the bytes of a Signature", () => {
  const newSignature = (bytes: unknown) => Java.use("android.content.pm.Signature").$new(bytes);
  const der = Java.use("android.util.Base64").decode(TEST_CERTIFICATE_DER_BASE64, 0);
  const certificateIn = (bytes: unknown, settings?: TestSettings) =>
    valueOf("android.content.pm.Signature", newSignature(bytes), settings).certificate;

  it("is shown by its fields, or as the hook file says for the class", () => {
    expect(certificateIn(der)).toMatchObject({ subject: "O=frooky, CN=frooky.test", sha256: TEST_CERTIFICATE_SHA256 });
    const types: InputTypes = { "java.security.cert.X509Certificate": { decoder: { call: ["getVersion"] } } };
    expect(certificateIn(der, { types })).toEqual({ getVersion: 3 });
  });

  it("is read by Android, also if the app has put a security provider of its own first", () => {
    const requested: string[] = [];
    const AppProvider = registerTestClass({
      name: "frooky.test.AppProvider",
      superClass: Java.use("java.security.Provider"),
      methods: {
        $init: {
          returnType: "void",
          argumentTypes: [],
          implementation(this: Java.Wrapper) {
            this.$super.$init.overload("java.lang.String", "double", "java.lang.String").call(this, "AppProvider", 1, "");
          },
        },
        getService: {
          returnType: "java.security.Provider$Service",
          argumentTypes: ["java.lang.String", "java.lang.String"],
          implementation: (type: string, algorithm: string) => {
            requested.push(`${type} ${algorithm}`);
            return null;
          },
        },
      },
    });
    const Security = Java.use("java.security.Security");
    Security.insertProviderAt(AppProvider.$new(), 1);
    try {
      expect(certificateIn(der)).toMatchObject({ subject: "O=frooky, CN=frooky.test", sha256: TEST_CERTIFICATE_SHA256 });
    } finally {
      Security.removeProvider("AppProvider");
    }

    expect(requested).toEqual([]);
  });

  it("is shown as bytes if they are no certificate, or more than maxBytesRead", () => {
    expect(certificateIn(javaBytes(0, 1))).toBe("0x0001");
    expect(certificateIn(der, { maxBytesRead: der.length - 1, maxLength: 2 })).toBe("0x3082...");
  });
});
