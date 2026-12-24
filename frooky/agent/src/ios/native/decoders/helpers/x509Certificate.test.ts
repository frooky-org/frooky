import { base64ToBytes } from "../../../../shared/bytes";
import { parseCertificate } from "./x509Certificate";

const der = (tag: number, ...parts: (number[] | string)[]): number[] => {
  const content = parts.flatMap((part) => (typeof part === "string" ? Array.from(part, (char) => char.charCodeAt(0)) : part));
  return [tag, ...(content.length < 0x80 ? [content.length] : [0x82, content.length >> 8, content.length & 0xff]), ...content];
};
const sequence = (...parts: number[][]) => der(0x30, ...parts);
const oid = (...bytes: number[]) => der(0x06, bytes);
const attribute = (type: number[], value: number[]) => der(0x31, sequence(type, value));

const COMMON_NAME = oid(0x55, 0x04, 0x03);
const RSA_WITH_SHA256 = sequence(oid(0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b), der(0x05));

function certificate({ serial = [1], subject = sequence(), dates = ["490101000000Z", "20500101000000Z"], extensions = [] as number[] }) {
  const validity = sequence(der(0x17, dates[0]), der(0x18, dates[1]));
  const publicKey = sequence(sequence(oid(0x2b, 0x65, 0x70)), der(0x03, [0, 1, 2]));
  const signed = sequence(der(0xa0, der(0x02, [2])), der(0x02, serial), RSA_WITH_SHA256, sequence(), validity, subject, publicKey, extensions);
  return new Uint8Array(sequence(signed, RSA_WITH_SHA256, der(0x03, [0])));
}

describe("parseCertificate", () => {
  it("reads the fields as Java shows them", () => {
    expect(parseCertificate(certificate({ serial: [0, 0x9a, 1] }))).toEqual({
      subject: "",
      issuer: "",
      serialNumber: "0x9a01",
      notBefore: "2049-01-01T00:00:00.000Z",
      notAfter: "2050-01-01T00:00:00.000Z",
      signatureAlgorithm: "SHA256withRSA",
      publicKey: { algorithm: "Ed25519", encoded: new Uint8Array(sequence(sequence(oid(0x2b, 0x65, 0x70)), der(0x03, [0, 1, 2]))) },
      subjectAlternativeNames: null,
    });
    expect(parseCertificate(certificate({ dates: ["500101000000Z", "20500101000000Z"] })).notBefore).toBe("1950-01-01T00:00:00.000Z");
  });

  it("writes a name in the order and with the quotes of Java", () => {
    const subject = sequence(
      attribute(oid(0x55, 0x04, 0x06), der(0x13, "CH")),
      attribute(COMMON_NAME, der(0x0c, 'a "b", c')),
      attribute(COMMON_NAME, der(0x1e, [0x00, 0x41, 0x26, 0x3a])),
      attribute(oid(0x2a, 0x03), der(0x02, [5])),
    );
    expect(parseCertificate(certificate({ subject })).subject).toBe('OID.1.2.3=#020105, CN=A\u263a, CN="a \\"b\\", c", C=CH');
  });

  it("reads every kind of alternative name", () => {
    const names = sequence(
      der(0x81, "a@b.c"),
      der(0x82, "frooky.test"),
      der(0xa4, sequence(attribute(COMMON_NAME, der(0x0c, "x")))),
      der(0x86, "https://b.c"),
      der(0x87, [10, 0, 0, 1]),
      der(0x87, [0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]),
      der(0x88, [0x2a, 0x03]),
    );
    const extension = sequence(oid(0x55, 0x1d, 0x11), der(0x01, [0xff]), der(0x04, names));
    const other = sequence(oid(0x55, 0x1d, 0x0f), der(0x04, der(0x03, [0])));
    expect(parseCertificate(certificate({ extensions: der(0xa3, sequence(other, extension)) })).subjectAlternativeNames).toEqual([
      [1, "a@b.c"],
      [2, "frooky.test"],
      [4, "CN=x"],
      [6, "https://b.c"],
      [7, "10.0.0.1"],
      [7, "2001:db8:0:0:0:0:0:1"],
      [8, "1.2.3"],
    ]);
  });

  it("throws for what isn't one", () => {
    for (const bytes of [new Uint8Array(0), new Uint8Array([0x30, 0x82]), base64ToBytes("Zm9v"), certificate({}).subarray(0, 60)]) {
      expect(() => parseCertificate(bytes)).toThrow();
    }
  });
});
