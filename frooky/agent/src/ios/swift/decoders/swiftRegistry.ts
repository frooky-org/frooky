import type { TypeEntry } from "../../../shared/decoders/decoderTypes";
import { character, dataBytes, elementsOfArray, elementsOfSet, entriesOfDictionary, isoTime, REFERENCE, string } from "./swiftValues";

// The types of Swift and of Apple's frameworks that frooky knows, by their name with the module, without generic arguments. A
// type without an entry, e.g. a struct or an enum, is shown by the rules in swiftDecodingRules.ts. An entry has the settings of
// `types` in a hook file, and the functions that get the data for the decoder.
export const SWIFT_REGISTRY: { types: Readonly<Record<string, TypeEntry<unknown>>> } = {
  types: {
    "Swift.String": string,
    "Swift.Character": character,
    "Swift.Array": { decoder: "elements", list: elementsOfArray },
    "Swift.ContiguousArray": { decoder: "elements", list: elementsOfArray },
    "Swift.Set": { decoder: "elements", list: elementsOfSet },
    "Swift.Dictionary": { decoder: "elements", map: entriesOfDictionary },
    "Swift.OpaquePointer": REFERENCE,
    "Swift.UnsafeRawPointer": REFERENCE,
    "Swift.UnsafeMutableRawPointer": REFERENCE,
    "Swift.UnsafePointer": REFERENCE,
    "Swift.UnsafeMutablePointer": REFERENCE,
    "Swift.AutoreleasingUnsafeMutablePointer": REFERENCE,
    "Foundation.Data": { decoder: "bytes", bytes: dataBytes },
    // Its only field is the number of seconds since 2001.
    "Foundation.Date": { decoder: "string", text: isoTime },
  },
};

export function settingsOf(type: string): TypeEntry<unknown> | undefined {
  const name = type.replace(/<.*/, "");
  return Object.hasOwn(SWIFT_REGISTRY.types, name) ? SWIFT_REGISTRY.types[name] : undefined;
}
