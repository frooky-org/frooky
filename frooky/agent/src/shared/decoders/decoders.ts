import { base64ReadLimit, bytesToString, decodeBase64Value, formatBytes, toHex } from "../bytes";
import type { DecoderChoice } from "../frookySettings";
import type { ConstantSet } from "./constantNames";
import { decodeBitmask, decodeConstant } from "./constantNames";
import { constantsWithValues, decoderParts } from "./decoderChoice";
import type { Decode, DecoderContext, DecoderFactory } from "./decoderTypes";
import { elementsDecoder } from "./elementsDecoder";
import { fieldDecoder, fieldsDecoder, membersDecoder } from "./membersDecoder";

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

const sha256: DecoderFactory = ({ entry: { bytes } }) =>
  bytes &&
  ((value, slice) => {
    const [data] = bytes(value, Infinity, slice);
    return Checksum.compute("sha256", data.slice().buffer);
  });

function constantsOf(context: DecoderContext<any>, asBits: boolean, example: string): Record<string, number> {
  const constants = constantsWithValues({ constant: context.options }) ?? context.resolver.namedConstants(context, asBits);
  if (!constants) throw new Error(`it needs its constants, e.g. '${example}'`);
  return constants;
}

const constant: DecoderFactory = (context) => {
  const { number, bits } = context.entry;
  if (!number) return undefined;
  const constants = constantsOf(context, false, "decoder: { constant: { AF_INET: 2 } }");
  return (value) => decodeConstant(number(value) as number | string | boolean, constants, bits && (() => bits(value)));
};

export function bitmaskDecoder({ entry: { bits } }: DecoderContext<any>, constants: ConstantSet): Decode<any> | undefined {
  return bits && ((value) => decodeBitmask(bits(value), constants));
}

const bitmask: DecoderFactory = (context) =>
  context.entry.bits && bitmaskDecoder(context, { constants: constantsOf(context, true, "decoder: { bitmask: { O_CREAT: 0x40 } }") });

const hashCode: DecoderFactory = ({ entry }) => entry.identity;
hashCode.sliceRoles = [];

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
  hashCode,
  elements: (context) => elementsDecoder(context),
  fields: fieldsDecoder,
  call: (context) => membersDecoder(context, context.options),
  as: (context) => context.resolver.decoderAs(context.options, context),
  // Only for the registries and the rules: a hook file can't name them.
  field: fieldDecoder,
  bytes: bytesDecoder,
  number: ({ entry }) => entry.number,
  // The address of a pointer, or the class and the hash code of an object.
  reference: ({ entry }) => entry.reference,
};

// A registry can also give the code of a decoder, as `{ cursor }`: its name with its function. Undefined for a decoder that only
// hooks of another language have, as `types` of a hook file applies to all of them.
export function decoderFactory(decoder: DecoderChoice, decoders: Readonly<Record<string, DecoderFactory>>): DecoderFactory | undefined {
  const { name, options } = decoderParts(decoder);
  if (typeof options === "function") return options as DecoderFactory;
  return [DECODERS, decoders].find((known) => Object.hasOwn(known, name))?.[name];
}
