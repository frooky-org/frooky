import ObjC from "frida-objc-bridge";
import { ObjectId } from "../../../shared/decoders/decodedValue";
import type { Content } from "../../../shared/decoders/valueReader";
import type { NativeObjects } from "../../../shared/native/decoders/nativeRegistry";
import { addressHashCode } from "../../../shared/utils";
import type { ClassInfo } from "./objcClassInfo";
import { classInfo, classInfoByName, hasClass, isObject, isTaggedPointer, nameOfClass } from "./objcClassInfo";
import { CONTENTS, description } from "./objcContents";
import type { ObjcField } from "./objcFields";
import { fieldsOfClass } from "./objcFields";
import { OBJC_REGISTRY } from "./objcRegistry";

// The type of an object at runtime, e.g. `@"__NSCFString"`, as in a type encoding of Objective-C, so that it isn't mistaken
// for a type of C. A class can be passed as an object too.
const OBJECT_OF_CLASS = /^@"(.+)"$/;
// Of an address that isn't one of an object. Only the address is shown, as its memory can have anything.
const NO_OBJECT = '@""';

export function typeOfObject(object: NativePointer): string {
  if (!hasClass(object)) return NO_OBJECT;
  const info = classInfo(object);
  return info ? `@"${info.className}"` : "Class";
}

function infoOf(type: string): ClassInfo | undefined {
  const [, className] = OBJECT_OF_CLASS.exec(type) ?? [];
  return className === undefined ? undefined : classInfoByName(className);
}

// Of the class of an object, by the type that typeOfObject() gives.
export function fieldsOfType(type: string): ObjcField[] {
  const info = infoOf(type);
  return info ? fieldsOfClass(info.handle) : [];
}

const isKnown = (className: string): boolean => Object.hasOwn(CONTENTS, className) || Object.hasOwn(OBJC_REGISTRY.types, className);

const shownName = ({ ancestors, publicName }: ClassInfo): string => ancestors.find((name) => !name.startsWith("_") && isKnown(name)) ?? publicName;

function identity(object: NativePointer): ObjectId {
  if (isTaggedPointer(object)) throw new Error("its value is in the pointer itself, so it has no address");
  if (!hasClass(object)) throw new Error("it is no object");
  const info = classInfo(object);
  return new ObjectId(info ? shownName(info) : nameOfClass(object), addressHashCode(object));
}

// Whether `-description` shows more than the class and the address, as the one of NSObject does.
function hasOwnDescription({ handle }: ClassInfo): boolean {
  const description = ObjC.selector("description");
  const [own, inherited]: NativePointer[] = [handle, ObjC.classes.NSObject.handle].map((cls) => ObjC.api.class_getInstanceMethod(cls, description));
  return !own.isNull() && !own.equals(inherited);
}

function contentOf(type: string): Content<NativePointer> {
  const info = infoOf(type);
  if (info) {
    const owner = info.ancestors.find((name) => Object.hasOwn(CONTENTS, name));
    return {
      shows: hasOwnDescription(info) ? "text" : "fields",
      text: description,
      reference: (object) => `${shownName(info)}@${addressHashCode(object)}`,
      identity,
      ...(owner !== undefined && CONTENTS[owner]),
    };
  }
  if (type === "SEL") return { shows: "text", text: (selector) => ObjC.selectorAsString(selector) };
  if (type === "Class") return { shows: "text", text: nameOfClass, identity };
  return { shows: "reference", reference: (value) => value.toString() };
}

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
  contentOf,
  isObject: (address, type) => type === "SEL" || isObject(address),
  identity,
};
