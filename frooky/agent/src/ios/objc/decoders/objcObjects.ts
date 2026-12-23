import ObjC from "frida-objc-bridge";
import { ObjectId } from "../../../shared/decoders/decodedValue";
import type { Content } from "../../../shared/decoders/valueReader";
import type { NativeObjects } from "../../../shared/native/decoders/nativeRegistry";
import { addressHashCode } from "../../../shared/utils";
import type { ClassInfo } from "./objcClassInfo";
import { classInfo, classInfoByName, infoOfClass, hasClass, isObject, isTaggedPointer, nameOfClass } from "./objcClassInfo";
import { CONTENTS, description } from "./objcContents";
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

export const typeOfClass = (objcClass: NativePointer): string => `@"${infoOfClass(objcClass).className}"`;

function infoOf(type: string): ClassInfo | undefined {
  const [, className] = OBJECT_OF_CLASS.exec(type) ?? [];
  return className === undefined ? undefined : classInfoByName(className);
}

// Of an object, by the type that typeOfObject() gives.
export const classOfType = (type: string): NativePointer | undefined => infoOf(type)?.handle;

const isKnown = (className: string): boolean => Object.hasOwn(CONTENTS, className) || Object.hasOwn(OBJC_REGISTRY.types, className);

const shownName = ({ ancestors, publicName }: ClassInfo): string => ancestors.find((name) => !name.startsWith("_") && isKnown(name)) ?? publicName;

function identity(object: NativePointer): ObjectId {
  if (isTaggedPointer(object)) throw new Error("its value is in the pointer itself, so it has no address");
  if (!hasClass(object)) throw new Error("it is no object");
  const info = classInfo(object);
  return new ObjectId(info ? shownName(info) : nameOfClass(object), addressHashCode(object));
}

const SWIFT_ROOT_CLASS = "_TtCs12_SwiftObject";
// The descriptors of `CustomStringConvertible` and `CustomDebugStringConvertible`.
const PROTOCOLS_WITH_TEXT = ["$ss23CustomStringConvertibleMp", "$ss28CustomDebugStringConvertibleMp"];

function hasTextInSwift(objcClass: NativePointer): boolean {
  const conforms = new NativeFunction(Module.getGlobalExportByName("swift_conformsToProtocol"), "pointer", ["pointer", "pointer"]);
  return PROTOCOLS_WITH_TEXT.some((protocol) => !conforms(objcClass, Module.getGlobalExportByName(protocol)).isNull());
}

// Whether `-description` shows more than the class and the address, as the one of NSObject does. The one of Swift's root class
// gives the text that the class has in Swift, or else its name.
export function hasOwnDescription(objcClass: NativePointer): boolean {
  const { class_getInstanceMethod, class_getSuperclass } = ObjC.api;
  let root = objcClass;
  for (let next: NativePointer = root; !next.isNull(); next = class_getSuperclass(root)) root = next;
  const selector = ObjC.selector("description");
  const [own, inherited]: NativePointer[] = [objcClass, root].map((cls) => class_getInstanceMethod(cls, selector));
  if (own.isNull() || !own.equals(inherited)) return !own.isNull();
  const rootName = nameOfClass(root);
  return rootName === SWIFT_ROOT_CLASS ? hasTextInSwift(objcClass) : rootName !== "NSObject";
}

function contentOf(type: string): Content<NativePointer> {
  const info = infoOf(type);
  if (info) {
    const owner = info.ancestors.find((name) => Object.hasOwn(CONTENTS, name));
    return {
      shows: hasOwnDescription(info.handle) ? ["text", "fields"] : "fields",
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
