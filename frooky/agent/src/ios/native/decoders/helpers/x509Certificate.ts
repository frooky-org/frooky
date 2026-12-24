import { bytesToString, toHex } from "../../../../shared/bytes";

// https://www.rfc-editor.org/rfc/rfc5280#section-4.1
export interface X509Certificate {
  subject: string;
  issuer: string;
  serialNumber: string;
  notBefore: string;
  notAfter: string;
  signatureAlgorithm: string;
  publicKey: { algorithm: string; encoded: Uint8Array };
  subjectAlternativeNames: [type: number, name: string][] | null;
}

interface DerValue {
  tag: number;
  content: Uint8Array;
  encoded: Uint8Array;
}

const TAG = { bitString: 0x03, oid: 0x06, utcTime: 0x17, bmpString: 0x1e, version: 0xa0, extensions: 0xa3 };
const TEXT_TAGS = [0x0c, 0x13, 0x14, 0x16];
const SUBJECT_ALTERNATIVE_NAME = "2.5.29.17";

// As Java names them.
const ATTRIBUTES: Record<string, string> = {
  "2.5.4.3": "CN",
  "2.5.4.4": "SURNAME",
  "2.5.4.5": "SERIALNUMBER",
  "2.5.4.6": "C",
  "2.5.4.7": "L",
  "2.5.4.8": "ST",
  "2.5.4.9": "STREET",
  "2.5.4.10": "O",
  "2.5.4.11": "OU",
  "2.5.4.12": "T",
  "2.5.4.42": "GIVENNAME",
  "2.5.4.43": "INITIALS",
  "2.5.4.44": "GENERATION",
  "2.5.4.46": "DNQ",
  "0.9.2342.19200300.100.1.1": "UID",
  "0.9.2342.19200300.100.1.25": "DC",
  "1.2.840.113549.1.9.1": "EMAILADDRESS",
};

const ALGORITHMS: Record<string, string> = {
  "1.2.840.10045.2.1": "EC",
  "1.2.840.10045.4.1": "SHA1withECDSA",
  "1.2.840.10045.4.3.2": "SHA256withECDSA",
  "1.2.840.10045.4.3.3": "SHA384withECDSA",
  "1.2.840.10045.4.3.4": "SHA512withECDSA",
  "1.2.840.113549.1.1.1": "RSA",
  "1.2.840.113549.1.1.4": "MD5withRSA",
  "1.2.840.113549.1.1.5": "SHA1withRSA",
  "1.2.840.113549.1.1.10": "RSASSA-PSS",
  "1.2.840.113549.1.1.11": "SHA256withRSA",
  "1.2.840.113549.1.1.12": "SHA384withRSA",
  "1.2.840.113549.1.1.13": "SHA512withRSA",
  "1.3.101.112": "Ed25519",
};

function valuesIn(bytes: Uint8Array): DerValue[] {
  const values: DerValue[] = [];
  for (let start = 0; start < bytes.length;) {
    let position = start + 2;
    let length = bytes[start + 1];
    if (length >= 0x80) {
      const end = position + (length & 0x7f);
      for (length = 0; position < end; position++) length = length * 256 + bytes[position];
    }
    const end = position + length;
    if (!(end <= bytes.length)) throw new Error("it is no DER");
    values.push({ tag: bytes[start], content: bytes.subarray(position, end), encoded: bytes.subarray(start, end) });
    start = end;
  }
  return values;
}

function oidOf(bytes: Uint8Array): string {
  const parts: number[] = [];
  let part = 0;
  for (const byte of bytes) {
    part = part * 128 + (byte & 0x7f);
    if (byte >= 0x80) continue;
    if (parts.length > 0) parts.push(part);
    else parts.push(Math.min(Math.floor(part / 40), 2), part - 40 * Math.min(Math.floor(part / 40), 2));
    part = 0;
  }
  return parts.join(".");
}

function textOf({ tag, content, encoded }: DerValue): string {
  if (TEXT_TAGS.includes(tag)) return bytesToString(content);
  if (tag !== TAG.bmpString) return `#${toHex(encoded).slice(2)}`;
  let text = "";
  for (let i = 0; i + 1 < content.length; i += 2) text += String.fromCharCode(content[i] * 256 + content[i + 1]);
  return text;
}

const quoted = (text: string): string => (/^\s|\s$|\s\s|[,+=<>#;"\\\n]/.test(text) ? `"${text.replace(/["\\]/g, "\\$&")}"` : text);

function attributeText(attribute: DerValue): string {
  const [type, value] = valuesIn(attribute.content);
  const oid = oidOf(type.content);
  const text = textOf(value);
  return `${ATTRIBUTES[oid] ?? `OID.${oid}`}=${text.startsWith("#") ? text : quoted(text)}`;
}

const nameOf = (name: DerValue): string =>
  valuesIn(name.content)
    .reverse()
    .map((attributes) => valuesIn(attributes.content).map(attributeText).join(" + "))
    .join(", ");

function timeOf({ tag, content }: DerValue): string {
  const text = bytesToString(content);
  const digits = tag === TAG.utcTime ? `${text < "50" ? "20" : "19"}${text}` : text;
  const [, year, month, day, hour, minute, second] = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/.exec(digits) ?? [];
  return second === undefined ? text : `${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`;
}

function algorithmOf(algorithm: DerValue): string {
  const oid = oidOf(valuesIn(algorithm.content)[0].content);
  return ALGORITHMS[oid] ?? oid;
}

function addressText(address: Uint8Array): string {
  if (address.length !== 16) return [...address].join(".");
  return Array.from({ length: 8 }, (_, i) => (address[2 * i] * 256 + address[2 * i + 1]).toString(16)).join(":");
}

// `GeneralName` of RFC 5280, whose tag has the number of its type.
function alternativeName({ tag, content, encoded }: DerValue): [number, string] {
  const type = tag & 0x1f;
  if (type === 1 || type === 2 || type === 6) return [type, bytesToString(content)];
  if (type === 4) return [type, nameOf(valuesIn(content)[0])];
  if (type === 7) return [type, addressText(content)];
  if (type === 8) return [type, oidOf(content)];
  return [type, toHex(encoded)];
}

function alternativeNames(extensions: DerValue | undefined): [number, string][] | null {
  if (!extensions) return null;
  for (const extension of valuesIn(valuesIn(extensions.content)[0].content)) {
    const parts = valuesIn(extension.content);
    if (oidOf(parts[0].content) !== SUBJECT_ALTERNATIVE_NAME) continue;
    const [names] = valuesIn(parts[parts.length - 1].content);
    return valuesIn(names.content).map(alternativeName);
  }
  return null;
}

const withoutSignByte = (integer: Uint8Array): Uint8Array => (integer.length > 1 && integer[0] === 0 ? integer.subarray(1) : integer);

export function parseCertificate(der: Uint8Array): X509Certificate {
  const [certificate] = valuesIn(der);
  const [signed] = valuesIn(certificate.content);
  const parts = valuesIn(signed.content);
  if (parts[0].tag === TAG.version) parts.shift();
  const [serialNumber, signature, issuer, validity, subject, publicKey, ...optional] = parts;
  const [notBefore, notAfter] = valuesIn(validity.content);
  return {
    subject: nameOf(subject),
    issuer: nameOf(issuer),
    serialNumber: toHex(withoutSignByte(serialNumber.content)),
    notBefore: timeOf(notBefore),
    notAfter: timeOf(notAfter),
    signatureAlgorithm: algorithmOf(signature),
    publicKey: { algorithm: algorithmOf(valuesIn(publicKey.content)[0]), encoded: publicKey.encoded },
    subjectAlternativeNames: alternativeNames(optional.find(({ tag }) => tag === TAG.extensions)),
  };
}
