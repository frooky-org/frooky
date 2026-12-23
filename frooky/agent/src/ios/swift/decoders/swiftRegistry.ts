import type { Registry, ValueSettings } from "../../../shared/decoders/decoderTypes";
import { objcObjects } from "../../objc/decoders/objcObjects";

// The types of Swift and of Apple's frameworks for which the rules aren't good enough: a collection is shown by its elements,
// bytes, text and numbers by their value, a type that is a class in Objective-C by the text of that, and any other struct by
// its fields. By their name with the module, without generic arguments. An entry has the settings of `types` in a hook file.
export const SWIFT_REGISTRY: { types: Readonly<Record<string, ValueSettings>> } = {
  types: {
    // Its only field is the number of seconds since 2001.
    "Foundation.Date": { decoder: "string" },
  },
};

export const swiftRegistry: Registry = {
  settingsOf: (type) => {
    const name = type.replace(/<.*/, "");
    return Object.hasOwn(SWIFT_REGISTRY.types, name) ? SWIFT_REGISTRY.types[name] : objcObjects.settingsOf!(type);
  },
  decoders: {},
};
