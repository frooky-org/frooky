import { lazy } from "../../../../shared/cache";
import { readersIn, settingsIn, withDecoders } from "../../../../shared/decoders/framework/decoderChoice";
import type { KnownType, ValueSettings } from "../../../../shared/decoders/framework/decoderTypes";
import type { ValueReaders } from "../../../../shared/decoders/framework/valueConverter";
import {
  addressText,
  bytesOfArray,
  characterReaders,
  dataBytes,
  digestBytes,
  elementsOfArray,
  elementsOfSet,
  entriesOfDictionary,
  isoTime,
  stringReaders,
} from "../helpers/swiftValues";
import { SWIFT_DECODERS } from "./decoders.generated";

// The types of Swift and of Apple's frameworks that frooky knows, by their name with the module. The generic arguments are only
// there if they matter. A type without an entry, e.g. a struct or an enum, is decoded by the rules in swiftDecodingRules.ts. An
// entry has the settings of `types` in a hook file and the functions that read a value. A type that needs more code has a
// decoder of its own, which names it in `types`.
const SWIFT_TYPES: Readonly<Record<string, KnownType<unknown>>> = {
  "Swift.String": { decoder: "string", ...stringReaders },
  "Swift.Character": { decoder: "string", ...characterReaders },
  "Swift.Array<Swift.UInt8>": { decoder: "bytes", bytes: bytesOfArray, list: elementsOfArray },
  "Swift.ContiguousArray<Swift.UInt8>": { decoder: "bytes", bytes: bytesOfArray, list: elementsOfArray },
  "Swift.Array": { decoder: "elements", list: elementsOfArray },
  "Swift.ContiguousArray": { decoder: "elements", list: elementsOfArray },
  "Swift.Set": { decoder: "elements", list: elementsOfSet },
  "Swift.Dictionary": { decoder: "elements", map: entriesOfDictionary },
  "Swift.OpaquePointer": { decoder: "reference", reference: addressText },
  "Swift.AutoreleasingUnsafeMutablePointer": { decoder: "reference", reference: addressText },
  "Foundation.Data": { decoder: "bytes", bytes: dataBytes },
  // Its only field is the number of seconds since 2001.
  "Foundation.Date": { decoder: "string", text: isoTime },
  "CryptoKit.Insecure.MD5Digest": { decoder: "hex", bytes: digestBytes(16) },
  "CryptoKit.Insecure.SHA1Digest": { decoder: "hex", bytes: digestBytes(20) },
  "CryptoKit.SHA256Digest": { decoder: "hex", bytes: digestBytes(32) },
  "CryptoKit.SHA384Digest": { decoder: "hex", bytes: digestBytes(48) },
  "CryptoKit.SHA512Digest": { decoder: "hex", bytes: digestBytes(64) },
  "CryptoKit.SHA3_256Digest": { decoder: "hex", bytes: digestBytes(32) },
  "CryptoKit.SHA3_384Digest": { decoder: "hex", bytes: digestBytes(48) },
  "CryptoKit.SHA3_512Digest": { decoder: "hex", bytes: digestBytes(64) },
};

// With the generic arguments, or else without them. They aren't at the end of a type in another one, e.g. `Swift.Array<Swift.Int>.Type`.
function entryIn(table: Readonly<Record<string, KnownType<unknown>>>, type: string): KnownType<unknown> | undefined {
  const name = [type, type.replace(/<.*>$/, "")].find((known) => Object.hasOwn(table, known));
  return name === undefined ? undefined : table[name];
}

export const isBuiltInType = (type: string): boolean => entryIn(SWIFT_TYPES, type) !== undefined;

// Built with the first value, as a decoder can need the rules, which need the types above.
const registry = lazy(() => withDecoders(SWIFT_TYPES, SWIFT_DECODERS));

const knownType = (type: string) => entryIn(registry(), type);

export const settingsOf = (type: string): ValueSettings | undefined => settingsIn(knownType(type));
export const readersOf = (type: string): ValueReaders<unknown> | undefined => readersIn(knownType(type));
