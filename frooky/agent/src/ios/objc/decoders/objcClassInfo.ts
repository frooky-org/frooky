import ObjC from "frida-objc-bridge";

// Cached per runtime class because Foundation class clusters expose private subclasses (e.g. __NSCFString).
// `ancestors` are the class and its superclasses, the nearest first.
export type ClassInfo = { className: string; publicName: string; ancestors: readonly string[] };
const infoByAddress = new Map<string, ClassInfo>();
const infoByName = new Map<string, ClassInfo>();

// Private class-cluster subclasses, e.g. __NSCFString, NSTaggedPointerString, NSPathStore2.
const isPrivateClassName = (name: string): boolean => name.startsWith("_") || name.startsWith("NSTagged") || name.startsWith("NSPath");

// Undefined for a class, which has a class of its own (the metaclass).
export function classInfo(handle: NativePointer): ClassInfo | undefined {
  const key = (ObjC.api.object_getClass(handle) as NativePointer).toString();
  let info = infoByAddress.get(key);
  if (info === undefined) {
    const object = new ObjC.Object(handle);
    if (object.$kind !== "instance") return undefined;
    const ancestors: string[] = [];
    for (let cls: ObjC.Object | null = object.$class; cls !== null; cls = cls.$superClass) ancestors.push(cls.$className);
    const className = object.$className;
    info = { className, publicName: ancestors.find((name) => !isPrivateClassName(name)) ?? className, ancestors };
    infoByAddress.set(key, info);
    infoByName.set(className, info);
  }
  return info;
}

// Of a class that classInfo() has seen.
export const classInfoByName = (className: string): ClassInfo | undefined => infoByName.get(className);

export const nameOfClass = (cls: NativePointer): string => ObjC.api.class_getName(cls).readUtf8String()!;

// A tagged pointer holds the value itself, e.g. of a short NSString or a small NSNumber: it is no address of an object.
export function isTaggedPointer(pointer: NativePointer): boolean {
  return !pointer.shr(63).isNull();
}
