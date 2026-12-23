import type { ValueSettings } from "../../../shared/decoders/decoderTypes";

// The classes of Apple's frameworks for which the rules aren't good enough: a collection is shown by its elements, bytes,
// text and numbers by their value, and any other object by its `-description` or its fields. An entry has the settings of `types` in a hook
// file. It also applies to the subclasses, and the closest one wins.
export const OBJC_REGISTRY: { types: Readonly<Record<string, ValueSettings>> } = {
  types: {
    // A subclass of NSNumber, but its text keeps the digits that a double can't hold.
    NSDecimalNumber: { decoder: "string" },
  },
};
