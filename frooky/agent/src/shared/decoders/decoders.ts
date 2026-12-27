import { base64ReadLimit, bytesToString, decodeBase64Value, formatBytes, toHex } from "../bytes";
import type { DecoderChoice } from "../frookySettings";
import { codeDecoder, isCodeDecoder } from "./codeDecoder";
import type { Constants, ConstantSet } from "./constantNames";
import { decodeBitmask, decodeConstant } from "./constantNames";
import { constantsWithValues, decoderParts } from "./decoderChoice";
import type { DecoderArgValues } from "./decoderArgs";
import type { BaseDecoderResolver } from "./baseDecoderResolver";
import type { DecoderContext, DecoderFactory, TypeEntry } from "./decoderTypes";
import { elementsDecoder } from "./elementsDecoder";
import { fieldDecoder, fieldsDecoder, membersDecoder } from "./membersDecoder";

// For a decoder that a part of the bytes is no use to.
export function allBytes<T>(bytes: NonNullable<TypeEntry<T>["bytes"]>, value: T, limit: number, slice?: DecoderArgValues): Uint8Array {
  const [data, hasMore] = bytes(value, limit, slice);
  if (hasMore) throw new Error(`it has more than ${limit} bytes, the limit of 'maxBytesRead'`);
  return data;
}

const string: DecoderFactory = ({ entry: { text, bytes }, settings: { maxLength } }) => {
  if (text) return (value, slice) => text(value, maxLength, slice);
  if (!bytes) return undefined;
  return (value, slice) => {
    const [data, hasMore] = bytes(value, maxLength, slice);
    return formatBytes(data, "string", hasMore);
  };
};

const hex: DecoderFactory = ({ entry: { bytes, bits }, settings: { maxLength } }) => {
  if (!bytes) return bits && ((value) => `0x${bits(value).toString(16)}`);
  return (value, slice) => {
    const [data, hasMore] = bytes(value, maxLength, slice);
    return toHex(data) + (hasMore ? "..." : "");
  };
};

const base64: DecoderFactory = ({ entry: { decoder, number, text, bytes }, settings: { maxLength } }) => {
  if (number) return undefined;
  const limit = base64ReadLimit(maxLength);
  if (text && (decoder === "string" || !bytes)) {
    return (value, slice) => {
      const encoded = text(value, limit, slice) ?? "";
      return decodeBase64Value(encoded.slice(0, limit), maxLength, encoded.length > limit);
    };
  }
  if (!bytes) return undefined;
  return (value, slice) => {
    const [encoded, inputTruncated] = bytes(value, limit, slice);
    return decodeBase64Value(bytesToString(encoded), maxLength, inputTruncated);
  };
};

const sha256: DecoderFactory = ({ entry: { bytes }, settings: { maxBytesRead } }) =>
  bytes &&
  ((value, slice) => {
    const data = allBytes(bytes, value, maxBytesRead, slice);
    return Checksum.compute("sha256", data.slice().buffer);
  });

function constantsOf(context: DecoderContext<any>, asBits: boolean, example: string): ConstantSet {
  const { options, resolver, type } = context;
  if (typeof options === "string") return resolver.systemConstants(options);
  const constants = constantsWithValues({ constant: options }) ?? resolver.namedConstants(options, type, asBits);
  if (!constants) throw new Error(`it needs its constants, e.g. '${example}'`);
  return { constants };
}

// The numbers of the names that `constant` and `bitmask` show, or undefined for another decoder.
export function constantsForFilter(decoder: DecoderChoice, resolver: BaseDecoderResolver<any>): Constants | undefined {
  const { name, options } = decoderParts(decoder);
  if (name !== "constant" && name !== "bitmask") return undefined;
  try {
    if (typeof options !== "string") return constantsWithValues(decoder) ?? resolver.namedConstants(options);
    const { constants, enumConstants } = resolver.systemConstants(options);
    return { ...enumConstants, ...constants };
  } catch {
    // The decoder logs why it has no constants, and shows the number.
    return undefined;
  }
}

const constant: DecoderFactory = (context) => {
  const { number, bits } = context.entry;
  if (!number) return undefined;
  const { constants } = constantsOf(context, false, "decoder: { constant: { AF_INET: 2 } }");
  return (value) => decodeConstant(number(value) as number | string | boolean, constants, bits && (() => bits(value)));
};

const bitmask: DecoderFactory = (context) => {
  const { bits, bitCount } = context.entry;
  if (!bits) return undefined;
  const constants = constantsOf(context, true, "decoder: { bitmask: { O_CREAT: 0x40 } }");
  return (value) => decodeBitmask(bits(value), constants, bitCount);
};

// The class and the id of an object, without what it holds.
const objectId: DecoderFactory = ({ entry }) => entry.identity;
objectId.sliceRoles = [];

// As text or as hex, as `byteFormat` says.
export const bytesDecoder: DecoderFactory = ({ entry: { bytes }, settings: { maxLength, byteFormat } }) =>
  bytes &&
  ((value, slice) => {
    const [data, hasMore] = bytes(value, maxLength, slice);
    return formatBytes(data, byteFormat, hasMore);
  });

const DECODERS: Record<string, DecoderFactory> = {
  string,
  hex,
  base64,
  sha256,
  constant,
  bitmask,
  elements: (context) => elementsDecoder(context),
  fields: fieldsDecoder,
  call: (context) => membersDecoder(context, context.options),
  // Only for the registries and the rules: a hook file can't name them.
  objectId,
  field: fieldDecoder,
  bytes: bytesDecoder,
  number: ({ entry }) => entry.number,
  // The address of a pointer, or the class and the id of an object.
  reference: ({ entry }) => entry.reference,
};

// A registry can also give the code of a decoder, as `{ cursor }`: its name with its file or its factory. Undefined for a decoder
// that only hooks of another language have, as `types` of a hook file applies to all of them.
export function decoderFactory(decoder: DecoderChoice, decoders: Readonly<Record<string, DecoderFactory>>): DecoderFactory | undefined {
  const { name, options } = decoderParts(decoder);
  if (isCodeDecoder(options)) return codeDecoder(options);
  if (typeof options === "function") return options as DecoderFactory;
  return [DECODERS, decoders].find((known) => Object.hasOwn(known, name))?.[name];
}
