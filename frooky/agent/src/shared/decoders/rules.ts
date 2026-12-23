import { formatBytes } from "../bytes";
import type { Decode, DecoderContext } from "./decoderTypes";
import { listDecoder, mapDecoder, pointeeDecoder } from "./elementsDecoder";
import { allSetFields, membersDecoder } from "./membersDecoder";
import type { ViewName } from "./valueReader";

type Rule = (context: DecoderContext<any>) => Decode<any> | undefined;

const RULES: Record<ViewName, Rule> = {
  list: (context) => listDecoder(context),
  map: (context) => mapDecoder(context),
  text: ({ content: { text }, settings: { maxLength } }) => text && ((value, slice) => text(value, maxLength, slice)),
  bytes: ({ content: { bytes }, settings: { maxLength, byteFormat } }) =>
    bytes &&
    ((value, slice) => {
      const [data, hasMore] = bytes(value, maxLength, slice);
      return formatBytes(data, byteFormat, hasMore);
    }),
  number: ({ content }) => content.number,
  pointee: (context) => pointeeDecoder(context),
  fields: (context) => {
    const { type, content, settings } = context;
    const { reader } = context.lookup;
    const limits = reader.objectLimits(type);
    // A struct in an object isn't a level of its own.
    const levels = limits.levels === Infinity ? Infinity : (settings.objectLevelsLeft ?? limits.levels);
    if (levels <= 0 && content.reference) return undefined;
    const count = reader.fields(type).length;
    // An object with many fields, e.g. a view, is one that the app works with, not data.
    if (count === 0 || count > limits.fields) return undefined;
    const ofType = { ...context, owner: type };
    if (levels === Infinity) return membersDecoder(ofType, { fields: ["*"] });
    return allSetFields({ ...ofType, settings: { ...settings, objectLevelsLeft: levels - 1 } });
  },
  reference: ({ content }) => content.reference,
};

// How a value is shown if nothing names a decoder for it: what fits best first, each only created if the one before doesn't work.
export function* decodersByRules(context: DecoderContext<any>): Generator<{ view: ViewName; decode: Decode<any> }, undefined> {
  for (const view of new Set<ViewName>([context.content.shows, "reference" as const].flat())) {
    const decode = RULES[view](context);
    if (decode) yield { view, decode };
  }
}
