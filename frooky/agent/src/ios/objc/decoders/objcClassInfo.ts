import ObjC from "frida-objc-bridge";

// Cached per runtime class because Foundation class clusters expose private subclasses (e.g. __NSCFString).
// `ancestors` are the class and its superclasses, the nearest first.
export type ClassInfo = { className: string; publicName: string; ancestors: readonly string[] };
const classInfoCache = new Map<string, ClassInfo>();

// Private class-cluster subclasses, e.g. __NSCFString, NSTaggedPointerString, NSPathStore2.
const isPrivateClassName = (name: string): boolean => name.startsWith("_") || name.startsWith("NSTagged") || name.startsWith("NSPath");

// Returns undefined for a class, which has a class of its own (the metaclass).
export function classInfo(handle: NativePointer): ClassInfo | undefined {
  const key = (ObjC.api.object_getClass(handle) as NativePointer).toString();
  let info = classInfoCache.get(key);
  if (info === undefined) {
    const object = new ObjC.Object(handle);
    if (object.$kind !== "instance") return undefined;
    const ancestors: string[] = [];
    for (let cls: ObjC.Object | null = object.$class; cls !== null; cls = cls.$superClass) ancestors.push(cls.$className);
    const className = object.$className;
    info = { className, publicName: ancestors.find((name) => !isPrivateClassName(name)) ?? className, ancestors };
    classInfoCache.set(key, info);
  }
  return info;
}

export function isKindOfClass(object: NativePointer, name: string): boolean {
  return classInfo(object)?.ancestors.includes(name) ?? false;
}

export function className(handle: NativePointer): string {
  return classInfo(handle)?.className ?? new ObjC.Object(handle).$className;
}

// A tagged pointer holds the value itself, e.g. of a short NSString or a small NSNumber: it is no address of an object.
export function isTaggedPointer(pointer: NativePointer): boolean {
  return !pointer.shr(63).isNull();
}
