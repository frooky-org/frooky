import ObjC from "frida-objc-bridge";
import { cached } from "../../../../shared/cache";
import type { DecodedException } from "../../../../shared/decoders/framework/decodedValue";
import { decoderParts, readersIn, settingsIn } from "../../../../shared/decoders/framework/decoderChoice";
import type { ValueReaders } from "../../../../shared/decoders/framework/valueConverter";
import type { NativeObjects } from "../../../../shared/native/decoders/framework/nativeRegistry";
import { objcMessages } from "../../objcBridgeWorkarounds";
import { hasAppCode, isAppClass } from "./objcAppCode";
import { classInfo, hasClass, identity, infoOf, infoOfClass, isKnown, isObject, knownClassOf, OBJECT_OF_CLASS, shownName } from "./objcClassInfo";
import { ruleFor } from "../framework/objcDecodingRules";
import { OBJC_REGISTRY } from "../framework/objcRegistry";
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

export const withoutGenericArgs = (name: string): string => {
  const shorter = name.replace(/<(?:->|[^<>])*>/g, "");
  return shorter === name ? name : withoutGenericArgs(shorter);
};

// A Swift class also has the names without its generic arguments, its module and the types around it, e.g. `Coordinator` for
// `MyApp.WebView.Coordinator`, unless a class of iOS that frooky knows has that name.
function namesOf(className: string): string[] {
  const parts = withoutGenericArgs(className).split(".");
  const shorter = parts.map((_, i) => parts.slice(i).join(".")).filter((name) => !isKnown(name));
  return [...new Set([className, ...shorter])];
}

// A class that is shown under the name of its superclass, e.g. an NSMutableArray as NSArray, is known better by the declared
// type.
function isNamedBy(declared: string, type: string): boolean {
  if (UNTYPED.test(declared)) return false;
  const info = infoOf(type);
  if (!info) return true;
  const name = /^[\w.]+/.exec(declared)?.[0] ?? "";
  const declaredClass = info.ancestors.findIndex((ancestor) => namesOf(ancestor).includes(name));
  return declaredClass >= 0 && info.ancestors.indexOf(shownName(info)) >= declaredClass;
}

const readersOf = (className: string): ValueReaders<NativePointer> | undefined =>
  isKnown(className) ? readersIn(OBJC_REGISTRY[className]) : undefined;

// The objects in an Objective-C hook. An event shows their class, unless the declared type names it.
export const objcObjects: NativeObjects & { identity: typeof identity } = {
  isType: (type) => OBJECT_OF_CLASS.test(type) || type === NO_OBJECT || type === "SEL" || type === "Class",
  runtimeType: (declared) => (declared === "SEL" || declared === "Class" ? undefined : typeOfObject),
  typeNames: (type) => infoOf(type)?.ancestors.flatMap(namesOf),
  shownType: (type) => {
    if (type === NO_OBJECT) return "void *";
    const info = infoOf(type);
    return info && shownName(info);
  },
  isNamedBy,
  settingsOf: (className) => (isKnown(className) ? settingsIn(OBJC_REGISTRY[className]) : undefined),
  readersOf,
  runsAppCode: (type, declaredBy) => {
    const objcClass = classOfType(type);
    const decoder = isKnown(declaredBy) && OBJC_REGISTRY[declaredBy].decoder;
    if (!objcClass || !decoder) return false;
    const { name, decoderClass } = decoderParts(decoder);
    // A collection that the app has written has to list its elements itself.
    if (name === "elements") return isAppClass(objcClass);
    return decoderClass?.calls !== undefined && hasAppCode(objcClass, decoderClass.calls);
  },
  ruleFor,
  isObject: (address, type) => type === "SEL" || isObject(address),
  identity,
};

const readersOfType = cached((type): ValueReaders<NativePointer> =>
  Object.assign({}, ruleFor(type), ...(objcObjects.typeNames!(type) ?? []).map(readersOf).reverse()),
);

// How an object is read, e.g. the NSArray behind an array of Swift.
export const readersOfObject = (object: NativePointer): ValueReaders<NativePointer> => readersOfType(typeOfObject(object));

// Any object can be thrown. The name of an NSException says what it is, as most have no class of their own.
export function objcException(thrown: NativePointer): DecodedException {
  const { className, ancestors } = infoOfClass(ObjC.api.object_getClass(thrown));
  if (!ancestors.includes("NSException")) return { type: className, value: stringText(objcMessages.description(thrown)) };
  const reason = objcMessages.reason(thrown);
  return { type: stringText(objcMessages.name(thrown)), ...(!reason.isNull() && { value: stringText(reason) }) };
}
