import ObjC from "frida-objc-bridge";
import { base64ToBytes } from "../../../shared/bytes";
import type { InheritedLimits } from "../../../shared/decoders/framework/decoderTypes";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../shared/defaultValues";
import type { DecoderChoice } from "../../../shared/frookySettings";
import type { InputTypes } from "../../../shared/input/inputTypes";
import { readTypes } from "../../../shared/input/inputTypes";
import { logger } from "../../../shared/logger";
import { NativeDecoderResolver } from "../../../shared/native/decoders/framework/nativeDecoderResolver";
import { ObjcDecoderResolver } from "./framework/objcDecoderResolver";
// oxlint-disable-next-line no-restricted-imports -- A Swift hook can have a certificate too.
import { SwiftDecoderResolver } from "../../swift/decoders/framework/swiftDecoderResolver";
import { CERTIFICATE } from "./helpers/certificates";
import { IOS_NATIVE_REGISTRY } from "../../native/decoders/framework/iosNativeRegistry";

const DER_BASE64 =
  "MIIBsTCCAVagAwIBAgIDGis8MAoGCCqGSM49BAMCMCcxFDASBgNVBAMMC2Zyb29reS50ZXN0MQ8wDQYDVQQKDAZmcm9va3kwHhcNMjYwOTMwMjMyOTM5WhcNMzYwOTI3MjMyOTM5WjAnMRQwEgYDVQQDDAtmcm9va3kudGVzdDEPMA0GA1UECgwGZnJvb2t5MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEpFzAKoJhcZDvt7XMFPRxdudy+81ActtlhrX7S9f6mFO1wPC/W+TnvWPtSMhw1mzazvHy1mnmGgwBdn/sfSNnS6NxMG8wHQYDVR0OBBYEFAVwlB8QlyhT1K+Rrrl0hDYegPIhMB8GA1UdIwQYMBaAFAVwlB8QlyhT1K+Rrrl0hDYegPIhMA8GA1UdEwEB/wQFMAMBAf8wHAYDVR0RBBUwE4ILZnJvb2t5LnRlc3SHBAoAAAEwCgYIKoZIzj0EAwIDSQAwRgIhANl5Ep1XzrwVP0rMwFpOSZwzekEXJWUdRKW+ORg8qEdhAiEAuAYXf5t4q4VETLQ3dlkxlrH2+1ACm928M5Fi2C+o/Ww=";
const SHA256 = "53d38f26714c02ee455115c7b4c610e8978e0b70865039bac08a1e007d4a14cd";
const FIELDS = {
  subject: "O=frooky, CN=frooky.test",
  issuer: "O=frooky, CN=frooky.test",
  serialNumber: "0x1a2b3c",
  notBefore: "2026-09-30T23:29:39.000Z",
  notAfter: "2036-09-27T23:29:39.000Z",
  signatureAlgorithm: "SHA256withECDSA",
  subjectAlternativeNames: [
    [2, "frooky.test"],
    [7, "10.0.0.1"],
  ],
  sha256: SHA256,
};

type Settings = Partial<InheritedLimits> & { decoder?: DecoderChoice; slice?: object; types?: InputTypes };

const RESOLVERS = {
  native: (decodable: any) => new NativeDecoderResolver(decodable, IOS_NATIVE_REGISTRY),
  objc: (decodable: any) => new ObjcDecoderResolver(decodable),
  swift: (decodable: any) => new SwiftDecoderResolver(decodable),
};

function decode(kind: keyof typeof RESOLVERS, type: string, value: unknown, { types, slice, ...settings }: Settings = {}): any {
  const { definitions, settings: settingsByType } = readTypes(types);
  const decodable = { type, types: definitions, settingsByType, settings: { ...DEFAULT_BASE_DECODER_SETTINGS, slice, ...settings } };
  return RESOLVERS[kind](decodable).resolveDecoder().decode(value, slice).value;
}

const dataOf = (bytes: Uint8Array): NativePointer =>
  ObjC.classes.NSData.dataWithBytes_length_(Memory.alloc(bytes.length + 1).writeByteArray(Array.from(bytes)), bytes.length).handle;

const stringOf = (text: string): NativePointer => ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String(text)).handle;

describe("certificates", () => {
  const der = base64ToBytes(DER_BASE64);
  const create = new NativeFunction(Module.getGlobalExportByName("SecCertificateCreateWithData"), "pointer", ["pointer", "pointer"]);
  const certificate = create(NULL, dataOf(der));

  let warnSpy: Mock;
  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
  });
  afterEach(() => {
    warnSpy.mockRestore();
  });
  const warnings = () => warnSpy.mock.calls.map(([message]) => String(message));

  it("are shown by their fields in every kind of hook", () => {
    expect(decode("native", CERTIFICATE, certificate)).toMatchObject(FIELDS);
    expect(decode("objc", CERTIFICATE, certificate)).toMatchObject(FIELDS);
    expect(decode("swift", "__C.SecCertificateRef", certificate)).toMatchObject(FIELDS);
    expect(decode("native", CERTIFICATE, certificate).publicKey).toMatchObject({ algorithm: "EC", format: "X.509" });
    expect(decode("native", CERTIFICATE, NULL)).toBeNull();
    expect(warnings()).toEqual([]);
  });

  it("are shown as the hook file says for the type", () => {
    const types: InputTypes = { SecCertificateRef: { decoder: "sha256" } };
    expect(decode("native", CERTIFICATE, certificate, { types })).toEqual({ sha256: SHA256 });
    expect(decode("swift", "__C.SecCertificateRef", certificate, { types })).toEqual({ sha256: SHA256 });
  });

  it("have the name of their type where the declaration doesn't say it", () => {
    const array = ObjC.classes.NSArray.arrayWithObject_(certificate).handle;

    for (const [kind, type] of [
      ["native", "CFArrayRef"],
      ["objc", "NSArray *"],
      ["swift", "__C.NSArray"],
    ] as const) {
      // prettier-ignore
      const [element] = decode(kind, type, array);
      expect(element.type).toBe(CERTIFICATE);
      expect(element.value).toMatchObject(FIELDS);
    }
    expect(decode("native", "CFTypeRef", certificate).type).toBe(CERTIFICATE);
    expect(decode("objc", "id", certificate, { decoder: "reference" })).toBe(`${CERTIFICATE}@${certificate}`);
  });

  it("are left alone by the entry for them, if it is another object", () => {
    expect(decode("native", CERTIFICATE, stringOf("no certificate"))).toBe("no certificate");
    expect(decode("native", "CFTypeRef", ObjC.classes.NSObject.alloc().init().handle).type).toBe("NSObject");
    const noObject = Memory.alloc(64);
    expect(decode("native", CERTIFICATE, noObject)).toBe(noObject.toString());
  });

  it("take the decoders for bytes and text, and the limits", () => {
    expect(decode("native", CERTIFICATE, certificate, { decoder: "sha256" })).toEqual({ sha256: SHA256 });
    expect(decode("objc", CERTIFICATE, certificate, { decoder: "hex", maxLength: 2 })).toBe("0x3082...");
    expect(decode("objc", CERTIFICATE, certificate, { decoder: "string" })).toContain("frooky.test");
    const cut = decode("native", CERTIFICATE, certificate, { maxLength: 8, maxItems: 1 });
    expect(cut).toMatchObject({ subject: "O=frooky...", subjectAlternativeNames: [[2, "frooky.test"], "[truncated at 1]"], sha256: SHA256 });
  });
});
