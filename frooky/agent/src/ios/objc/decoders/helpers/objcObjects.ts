import ObjC from "frida-objc-bridge";
import type { TypeEntry } from "../../../../shared/decoders/decoderTypes";
import type { NativeObjects } from "../../../../shared/native/decoders/nativeRegistry";
import { objcMessages } from "../../objcBridgeWorkarounds";
import { classInfo, hasClass, identity, infoOf, infoOfClass, isObject, knownClassOf, OBJECT_OF_CLASS, shownName } from "./objcClassInfo";
import { ruleFor } from "../objcDecodingRules";
import { OBJC_REGISTRY } from "../objcRegistry";
import { stringText } from "./objcValues";

// Of an address that isn't one of an object. Only the address is shown, as its memory can have anything.
const NO_OBJECT = '@""';

export function typeOfObject(object: NativePointer): string {
  const known = knownClassOf(object);
  if (known) return known.type;
  if (!hasClass(object)) return NO_OBJECT;
  return classInfo(object)?.type ?? "Class";
}

export const typeOfClass = (objcClass: NativePointer): string => infoOfClass(objcClass).type;

// Of an object, by the type that typeOfObject() gives.
export const classOfType = (type: string): NativePointer | undefined => infoOf(type)?.handle;

const UNTYPED = /^(id|instancetype)\b/;

// `Session *` also names a class of Swift, MyApp.Session. A class that is shown under the name of its superclass, e.g. an
// NSMutableArray as NSArray, is known better by the declared type.
function isNamedBy(declared: string, type: string): boolean {
  if (UNTYPED.test(declared)) return false;
  const info = infoOf(type);
  if (!info) return true;
  const name = /^[\w.]+/.exec(declared)?.[0];
  const declaredClass = info.ancestors.findIndex((ancestor) => ancestor === name || ancestor.endsWith(`.${name}`));
  return declaredClass >= 0 && info.ancestors.indexOf(shownName(info)) >= declaredClass;
}

// The objects in an Objective-C hook. An event shows their class, unless the declared type names it.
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
  isNamedBy,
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

// As Java writes one: its name and what it says. Any object can be thrown.
export function exceptionText(thrown: NativePointer): string {
  const { className, ancestors } = infoOfClass(ObjC.api.object_getClass(thrown));
  if (!ancestors.includes("NSException")) return `${className}: ${stringText(objcMessages.description(thrown))}`;
  const reason = objcMessages.reason(thrown);
  const name = stringText(objcMessages.name(thrown));
  return reason.isNull() ? name : `${name}: ${stringText(reason)}`;
}
