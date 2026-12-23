import { base64ReadLimit, bytesToString, decodeBase64Value, formatBytes, toHex } from "../bytes";
import type { DecoderChoice } from "../frookySettings";
import type { ConstantSet } from "./constantNames";
import { decodeBitmask, decodeConstant } from "./constantNames";
import { constantsWithValues, decoderParts } from "./decoderChoice";
import type { Decode, DecoderContext, DecoderFactory, Registry } from "./decoderTypes";
import { elementsDecoder } from "./elementsDecoder";
import { allSetFields, fieldDecoder, membersDecoder } from "./membersDecoder";

const string: DecoderFactory = ({ content: { text, bytes }, settings: { maxLength } }) => {
  if (text) return (value, slice) => text(value, maxLength, slice);
  if (!bytes) return undefined;
  return (value, slice) => {
    const [data, hasMore] = bytes(value, maxLength, slice);
    return formatBytes(data, "string", hasMore);
  };
};

const hex: DecoderFactory = ({ content: { bytes, bits }, settings: { maxLength } }) => {
  if (!bytes) return bits && ((value) => `0x${bits(value).toString(16)}`);
  return (value, slice) => {
    const [data, hasMore] = bytes(value, maxLength, slice);
    return toHex(data) + (hasMore ? "..." : "");
  };
};

const base64: DecoderFactory = ({ content: { shows, text, bytes }, settings: { maxLength } }) => {
  const limit = base64ReadLimit(maxLength);
  if (text && (shows === "text" || !bytes)) {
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

const sha256: DecoderFactory = ({ content: { bytes } }) =>
  bytes &&
  ((value, slice) => {
    const [data] = bytes(value, Infinity, slice);
    return Checksum.compute("sha256", data.slice().buffer);
  });

function constantsOf(context: DecoderContext<any>, asBits: boolean, example: string): Record<string, number> {
  const constants = constantsWithValues({ constant: context.options }) ?? context.lookup.reader.namedConstants?.(context, asBits);
  if (!constants) throw new Error(`it needs its constants, e.g. '${example}'`);
  return constants;
}

const constant: DecoderFactory = (context) => {
  const { number } = context.content;
  if (!number) return undefined;
  const constants = constantsOf(context, false, "decoder: { constant: { AF_INET: 2 } }");
  return (value) => decodeConstant(number(value) as number | string | boolean, constants);
};

export function bitmaskDecoder({ content: { bits } }: DecoderContext<any>, constants: ConstantSet): Decode<any> | undefined {
  return bits && ((value) => decodeBitmask(bits(value), constants));
}

const bitmask: DecoderFactory = (context) =>
  context.content.bits && bitmaskDecoder(context, { constants: constantsOf(context, true, "decoder: { bitmask: { O_CREAT: 0x40 } }") });

const hashCode: DecoderFactory = ({ content }) => content.identity;
hashCode.sliceRoles = [];

const DECODERS: Record<string, DecoderFactory> = {
  string,
  hex,
  base64,
  sha256,
  constant,
  bitmask,
  hashCode,
  elements: (context) => elementsDecoder(context),
  fields: (context) =>
    context.options === undefined && context.author === "registry"
      ? allSetFields(context)
      : membersDecoder(context, context.options ?? { fields: ["*"] }),
  getters: (context) => membersDecoder(context, context.options ?? { getters: context.lookup.reader.defaultGetters ?? ["*"] }),
  // Only for the registries: a hook file can't name it.
  field: fieldDecoder,
};

// A registry can also give the code of a decoder, as `{ cursor }`: its name with its function. Undefined for a decoder that only
// hooks of another language have, as `types` of a hook file applies to all of them.
export function decoderFactory(decoder: DecoderChoice, { decoders }: Pick<Registry, "decoders">): DecoderFactory | undefined {
  const { name, options } = decoderParts(decoder);
  if (typeof options === "function") return options as DecoderFactory;
  return [DECODERS, decoders].find((known) => Object.hasOwn(known, name))?.[name];
}
