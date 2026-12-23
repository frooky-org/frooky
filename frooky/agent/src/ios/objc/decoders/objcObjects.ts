import type { TypeEntry } from "../../../shared/decoders/decoderTypes";
import type { NativeObjects } from "../../../shared/native/decoders/nativeRegistry";
import { classInfo, hasClass, identity, infoOf, infoOfClass, isObject, OBJECT_OF_CLASS, shownName } from "./objcClassInfo";
import { ruleFor } from "./objcDecodingRules";
import { OBJC_REGISTRY } from "./objcRegistry";

// Of an address that isn't one of an object. Only the address is shown, as its memory can have anything.
const NO_OBJECT = '@""';

export function typeOfObject(object: NativePointer): string {
  if (!hasClass(object)) return NO_OBJECT;
  const info = classInfo(object);
  return info ? `@"${info.className}"` : "Class";
}

export const typeOfClass = (objcClass: NativePointer): string => `@"${infoOfClass(objcClass).className}"`;

// Of an object, by the type that typeOfObject() gives.
export const classOfType = (type: string): NativePointer | undefined => infoOf(type)?.handle;

const UNTYPED = /^(id|instancetype)\b/;

// The objects in an Objective-C hook. An event shows their class, unless the declared type names one.
export const objcObjects: NativeObjects & { identity: typeof identity } = {
  isType: (type) => OBJECT_OF_CLASS.test(type) || type === NO_OBJECT || type === "SEL" || type === "Class",
  runtimeType: (declared) => (declared === "SEL" || declared === "Class" ? undefined : typeOfObject),
  typeNames: (type) =>
    // A Swift class also has the name without its module, e.g. `Credentials` for `MyApp.Credentials`.
    infoOf(type)?.ancestors.flatMap((name) => (name.includes(".") ? [name, name.slice(name.lastIndexOf(".") + 1)] : [name])),
  shownType: (type) => {
    if (type === NO_OBJECT) return "void *";
    const info = infoOf(type);
    return info && shownName(info);
  },
  classNamedBy: (declared) => (UNTYPED.test(declared) ? undefined : /^\w+/.exec(declared)?.[0]),
  settingsOf: (className) => (Object.hasOwn(OBJC_REGISTRY.types, className) ? OBJC_REGISTRY.types[className] : undefined),
  ruleFor,
  isObject: (address, type) => type === "SEL" || isObject(address),
  identity,
};

// What the registry and the rules say about an object together, e.g. about the NSArray behind an array of Swift.
export function entryOfObject(object: NativePointer): TypeEntry<NativePointer> {
  const type = typeOfObject(object);
  return Object.assign({}, ruleFor(type), ...(objcObjects.typeNames!(type) ?? []).map((name) => objcObjects.settingsOf!(name)).reverse());
}
