import ObjC from "frida-objc-bridge";

// Cached per runtime class because Foundation class clusters expose private subclasses (e.g. __NSCFString).
// `ancestors` are the class and its superclasses, the nearest first.
export type ClassInfo = { handle: NativePointer; className: string; publicName: string; ancestors: readonly string[] };
const infoByAddress = new Map<string, ClassInfo>();
const infoByName = new Map<string, ClassInfo>();

// Private class-cluster subclasses, e.g. __NSCFString, NSTaggedPointerString, NSPathStore2.
const isPrivateClassName = (name: string): boolean => name.startsWith("_") || name.startsWith("NSTagged") || name.startsWith("NSPath");

let classMask: NativePointer | undefined;

// NULL for memory that can't be read. object_getClass() would end the app on a device if the memory has no signed class.
function classOf(object: NativePointer): NativePointer {
  classMask ??= Module.getGlobalExportByName("objc_debug_isa_class_mask").readPointer();
  try {
    return object.readPointer().and(classMask);
  } catch {
    return NULL;
  }
}

// Whether the address, which a hook file or a method only declares to be an object, is one. A `sqlite3 *` isn't, and to use its
// first bytes as a class would crash the app. The class of every metaclass is that of the root class, which is its own class.
export function hasClass(object: NativePointer): boolean {
  const ownClass: NativePointer = isTaggedPointer(object) ? ObjC.api.object_getClass(object) : classOf(object);
  if (infoByAddress.has(ownClass.toString())) return true;
  const rootMetaclass = classOf(classOf(ownClass));
  return !rootMetaclass.isNull() && rootMetaclass.equals(classOf(rootMetaclass));
}

let mallocSize: NativeFunction<number | UInt64, [NativePointer]> | undefined;
let dladdr: NativeFunction<number, [NativePointer, NativePointer]> | undefined;
const imageInfo = Memory.alloc(4 * Process.pointerSize);

// Whether an address in memory that may not be initialized, e.g. the `NSError *` of a method that failed, is one of an object.
// A freed object can still have its class.
export function isObject(address: NativePointer): boolean {
  if (!hasClass(address)) return false;
  if (isTaggedPointer(address)) return true;
  mallocSize ??= new NativeFunction(Module.getGlobalExportByName("malloc_size"), "size_t", ["pointer"]);
  if (Number(mallocSize(address)) > 0) return true;
  // A constant, e.g. a string literal, is in the image of its library.
  dladdr ??= new NativeFunction(Module.getGlobalExportByName("dladdr"), "int", ["pointer", "pointer"]);
  return dladdr(address, imageInfo) !== 0;
}

export function infoOfClass(objcClass: NativePointer): ClassInfo {
  const key = objcClass.toString();
  let info = infoByAddress.get(key);
  if (info === undefined) {
    const ancestors: string[] = [];
    for (let cls = objcClass; !cls.isNull(); cls = ObjC.api.class_getSuperclass(cls)) ancestors.push(nameOfClass(cls));
    const [className] = ancestors;
    info = { handle: objcClass, className, publicName: ancestors.find((name) => !isPrivateClassName(name)) ?? className, ancestors };
    infoByAddress.set(key, info);
    infoByName.set(className, info);
  }
  return info;
}

// Undefined for a class, which has a class of its own (the metaclass).
export function classInfo(handle: NativePointer): ClassInfo | undefined {
  const ownClass: NativePointer = ObjC.api.object_getClass(handle);
  if (!infoByAddress.has(ownClass.toString()) && new ObjC.Object(handle).$kind !== "instance") return undefined;
  return infoOfClass(ownClass);
}

// Of a class that infoOfClass() has seen.
export const classInfoByName = (className: string): ClassInfo | undefined => infoByName.get(className);

export const nameOfClass = (cls: NativePointer): string => ObjC.api.class_getName(cls).readUtf8String()!;

// A tagged pointer holds the value itself, e.g. of a short NSString or a small NSNumber: it is no address of an object.
export function isTaggedPointer(pointer: NativePointer): boolean {
  return !pointer.shr(63).isNull();
}
