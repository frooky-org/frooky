import ObjC from "frida-objc-bridge";
import { lazy } from "../../../../shared/cache";
import { ObjectId } from "../../../../shared/decoders/framework/decodedValue";
import { OBJC_REGISTRY } from "../framework/objcRegistry";
import { CERTIFICATE, isCertificate } from "./certificates";
import { isAppClass } from "./objcAppCode";

// Cached per runtime class because Foundation class clusters expose private subclasses (e.g. __NSCFString).
// `ancestors` are the class and its superclasses, the nearest first, and `type` is the one of its objects, see OBJECT_OF_CLASS.
// `names` are those of the class itself, the readable one last. The class that the runtime creates for an observed object has those of
// the object's own class.
export type ClassInfo = {
  handle: NativePointer;
  className: string;
  names: readonly string[];
  type: string;
  publicName: string;
  ancestors: readonly string[];
};
const infoByAddress = new Map<string, ClassInfo>();
const infoByName = new Map<string, ClassInfo>();
// Those that passed the checks of hasClass(), also classes of Swift.
const checkedClasses = new Set<string>();

// Private subclasses, e.g. __NSCFString, NSTaggedPointerString, NSPathStore2 or NSConcreteNotification, and those that the
// runtime creates for an observed object, e.g. NSKVONotifying_Session.
const isPrivateClassName = (name: string): boolean => /^(_|NSTagged|NSPath|NSConcrete|NSKVONotifying_)/.test(name);

// The class that the runtime creates for an observed object. Its setters are functions of Foundation, which all these classes
// share, and call the ones of the object's own class.
export const isObservedClass = (name: string): boolean => name.startsWith("NSKVONotifying_");

const CLASS_MASK = Module.getGlobalExportByName("objc_debug_isa_class_mask").readPointer();

// NULL for memory that can't be read. object_getClass() would end the app on a device if the memory has no signed class.
function classOf(object: NativePointer): NativePointer {
  try {
    return object.readPointer().and(CLASS_MASK);
  } catch {
    return NULL;
  }
}

// Whether the address, which a hook file or a method only declares to be an object, is one. A `sqlite3 *` isn't, and to use its
// first bytes as a class would crash the app. The class of every metaclass is that of the root class, e.g. of NSObject. Only
// this one is its own class, and its superclass is the root class.
export function hasClass(object: NativePointer): boolean {
  const ownClass: NativePointer = isTaggedPointer(object) ? ObjC.api.object_getClass(object) : classOf(object);
  const key = ownClass.toString();
  if (checkedClasses.has(key)) return true;
  const metaclass = classOf(ownClass);
  const rootMetaclass = classOf(metaclass);
  const rootClass = classOf(rootMetaclass.add(Process.pointerSize));
  const isRoot = [rootMetaclass, rootClass].every((cls) => classOf(cls).equals(rootMetaclass)) && !rootClass.equals(rootMetaclass);
  // `ownClass` is an instance of the root class, not a class, if its class is no metaclass.
  const isClass = isRoot && !rootMetaclass.isNull() && !metaclass.equals(rootClass);
  if (isClass) checkedClasses.add(key);
  return isClass;
}

// Most objects that a hook gets have the class of the last one.
let lastInfo: ClassInfo | undefined;

// The class of an object that has one which frooky has seen, without the checks of hasClass(), which only a new class needs.
export function knownClassOf(object: NativePointer): ClassInfo | undefined {
  const ownClass: NativePointer = isTaggedPointer(object) ? ObjC.api.object_getClass(object) : classOf(object);
  if (!lastInfo?.handle.equals(ownClass)) {
    const info = infoByAddress.get(ownClass.toString());
    if (!info) return undefined;
    lastInfo = info;
  }
  return lastInfo.className === CORE_FOUNDATION_CLASS ? undefined : lastInfo;
}

const mallocSize = new NativeFunction(Module.getGlobalExportByName("malloc_size"), "size_t", ["pointer"]);
const dladdr = new NativeFunction(Module.getGlobalExportByName("dladdr"), "int", ["pointer", "pointer"]);
const imageInfo = Memory.alloc(4 * Process.pointerSize);

// Whether an address in memory that may not be initialized, e.g. the `NSError *` of a method that failed, is one of an object.
// A freed object can still have its class.
export function isObject(address: NativePointer): boolean {
  if (!hasClass(address)) return false;
  if (isTaggedPointer(address)) return true;
  if (Number(mallocSize(address)) > 0) return true;
  // A constant, e.g. a string literal, is in the image of its library.
  return dladdr(address, imageInfo) !== 0;
}

// An app can name a class like a private one of iOS, e.g. `_Session`. What iOS creates at runtime extends one of its private classes.
function isNamedByApp(objcClass: NativePointer): boolean {
  if (!isAppClass(objcClass)) return false;
  if (!ObjC.api.class_getImageName(objcClass).isNull()) return true;
  const superclass: NativePointer = ObjC.api.class_getSuperclass(objcClass);
  return isNamedByApp(superclass) || !isPrivateClassName(nameOfClass(superclass));
}

export function infoOfClass(objcClass: NativePointer): ClassInfo {
  const key = objcClass.toString();
  let info = infoByAddress.get(key);
  if (info === undefined) {
    const ancestors: string[] = [];
    for (let cls = objcClass; !cls.isNull(); cls = ObjC.api.class_getSuperclass(cls)) ancestors.push(...namesOfClass(cls));
    const className = nameOfClass(objcClass);
    const observed = isObservedClass(className) ? infoOfClass(ObjC.api.class_getSuperclass(objcClass)) : undefined;
    const names = observed?.names ?? namesOfClass(objcClass);
    const shown = isNamedByApp(objcClass) ? names.at(-1) : ancestors.find((name) => !isPrivateClassName(name));
    const publicName = observed?.publicName ?? shown ?? className;
    info = { handle: objcClass, className, names, type: typeOf(className), publicName, ancestors };
    infoByAddress.set(key, info);
    infoByName.set(className, info);
  }
  return info;
}

// Undefined for a class, which has a class of its own (the metaclass).
export function classInfo(handle: NativePointer): ClassInfo | undefined {
  const ownClass: NativePointer = ObjC.api.object_getClass(handle);
  if (!infoByAddress.has(ownClass.toString()) && new ObjC.Object(handle).$kind !== "instance") return undefined;
  const info = infoOfClass(ownClass);
  return info.className === CORE_FOUNDATION_CLASS && isCertificate(handle) ? certificateInfo(info) : info;
}

// Of all types of Core Foundation without a class of their own, so a certificate gets the name of its type.
const CORE_FOUNDATION_CLASS = "__NSCFType";

function certificateInfo(info: ClassInfo): ClassInfo {
  let known = infoByName.get(CERTIFICATE);
  if (!known) {
    known = { ...info, className: CERTIFICATE, type: typeOf(CERTIFICATE), publicName: CERTIFICATE, ancestors: [CERTIFICATE, ...info.ancestors] };
    infoByName.set(CERTIFICATE, known);
  }
  return known;
}

// Of a class that infoOfClass() has seen.
const classInfoByName = (className: string): ClassInfo | undefined => infoByName.get(className);

export const nameOfClass = (cls: NativePointer): string => ObjC.api.class_getName(cls).readUtf8String()!;

const demangle = lazy(
  () => new NativeFunction(Module.getGlobalExportByName("swift_demangle"), "pointer", ["pointer", "size_t", "pointer", "pointer", "uint32"]),
);

function swiftNameOf(mangledName: string): string {
  const demangled = demangle()(Memory.allocUtf8String(mangledName), mangledName.length, NULL, NULL, 0);
  const name = demangled.readUtf8String() ?? mangledName;
  ObjC.api.free(demangled);
  // A private class is `MyApp.(Hidden in _0123...)`, and one in an extension `(extension in MyApp):Foundation.URL.Entry`.
  return name.replace(/\(extension in \w+\):/g, "").replace(/\((\S+) in _\w+\)/g, "$1");
}

// The runtime names a Swift class that is nested, private or generic by its mangled name, e.g. `_TtCV5MyApp7WebView11Coordinator`.
// Such a class of iOS is private. The name that is shown is the last one, as isNamedBy() compares positions.
export function namesOfClass(cls: NativePointer): string[] {
  const name = nameOfClass(cls);
  return name.startsWith("_Tt") && isAppClass(cls) ? [name, swiftNameOf(name)] : [name];
}

// A tagged pointer holds the value itself, e.g. of a short NSString or a small NSNumber: it is no address of an object.
function isTaggedPointer(pointer: NativePointer): boolean {
  return pointer.compare(FIRST_TAGGED_POINTER) >= 0;
}

const FIRST_TAGGED_POINTER = ptr("0x8000000000000000");

// The type of an object at runtime, e.g. `@"__NSCFString"`, as in a type encoding of Objective-C, so that it isn't mistaken
// for a type of C. A class can be passed as an object too.
export const OBJECT_OF_CLASS = /^@"(.+)"$/;

const typeOf = (className: string): string => `@"${className}"`;

// Of the type that typeOfObject() gives.
export function infoOf(type: string): ClassInfo | undefined {
  const [, className] = OBJECT_OF_CLASS.exec(type) ?? [];
  return className === undefined ? undefined : classInfoByName(className);
}

export const isKnown = (className: string): boolean => Object.hasOwn(OBJC_REGISTRY, className);

// The name that an event has for a class, e.g. NSString for a private subclass of it.
export const shownName = ({ ancestors, publicName }: ClassInfo): string =>
  ancestors.find((name) => !name.startsWith("_") && isKnown(name)) ?? publicName;

export function identity(object: NativePointer): ObjectId {
  if (isTaggedPointer(object)) throw new Error("its value is in the pointer itself, so it has no address");
  if (!hasClass(object)) throw new Error("it is no object");
  const info = classInfo(object);
  return new ObjectId(`${info ? shownName(info) : nameOfClass(object)}@${String(object)}`, String(object));
}
