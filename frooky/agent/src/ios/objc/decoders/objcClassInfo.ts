import ObjC from "frida-objc-bridge";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { addressHashCode } from "../../../shared/utils";

export type ObjectFamily = "string" | "data" | "number" | "decimal" | "array" | "set" | "dictionary" | "url" | "null" | "other";

const FAMILY_BY_CLASS: Record<string, ObjectFamily> = {
  NSString: "string",
  NSData: "data",
  NSNumber: "number",
  // A subclass of NSNumber, but its decimal string keeps the digits a double can't hold.
  NSDecimalNumber: "decimal",
  NSArray: "array",
  NSOrderedSet: "array",
  NSSet: "set",
  NSDictionary: "dictionary",
  NSURL: "url",
  NSNull: "null",
};

// Cached per runtime class because Foundation class clusters expose private subclasses (e.g. __NSCFString).
export type ClassInfo = { family: ObjectFamily; className: string; publicName: string };
const classInfoCache = new Map<string, ClassInfo>();

// Returns undefined for a class, which has a class of its own (the metaclass).
export function classInfo(handle: NativePointer): ClassInfo | undefined {
  const key = (ObjC.api.object_getClass(handle) as NativePointer).toString();
  let info = classInfoCache.get(key);
  if (info === undefined) {
    const object = new ObjC.Object(handle);
    if (object.$kind !== "instance") return undefined;
    let family: ObjectFamily = "other";
    let publicName: string | undefined;
    for (let cls: ObjC.Object | null = object.$class; cls !== null; cls = cls.$superClass) {
      const name = cls.$className;
      // Skip private class-cluster subclasses (e.g. __NSCFString, NSTaggedPointerString, NSPathStore2).
      if (publicName === undefined && !name.startsWith("_") && !name.startsWith("NSTagged") && !name.startsWith("NSPath")) publicName = name;
      if (FAMILY_BY_CLASS[name]) {
        family = FAMILY_BY_CLASS[name];
        publicName = name;
        break;
      }
    }
    const className = object.$className;
    info = { family, className, publicName: publicName ?? className };
    classInfoCache.set(key, info);
  }
  return info;
}

export function className(handle: NativePointer): string {
  return classInfo(handle)?.className ?? new ObjC.Object(handle).$className;
}

// A tagged pointer holds the value itself, e.g. of a short NSString or a small NSNumber: it is no address of an object.
export function isTaggedPointer(pointer: NativePointer): boolean {
  return !pointer.shr(63).isNull();
}

export function objectIdentity(object: NativePointer): Pick<DecodedValue, "value" | "hashCode"> {
  return { value: classInfo(object)?.publicName ?? className(object), hashCode: addressHashCode(object) };
}
