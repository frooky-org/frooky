import ObjC from "frida-objc-bridge";
import { isAppClass } from "./decoders/helpers/objcAppCode";

// Objective-C has no `abstract`. But if a class of iOS has its own `alloc`, the app mostly gets an object of a private subclass that has the
// code, e.g. `__NSArrayM`. To call it would be exact, but ends the app where it raises an exception, e.g. for NSJSONSerialization.
export function isAbstractClass(objcClass: NativePointer): boolean {
  const key = objcClass.toString();
  let isAbstract = knownClasses.get(key);
  // An app has its own `alloc` for other reasons, e.g. for a singleton.
  if (isAbstract === undefined) knownClasses.set(key, (isAbstract = hasOwnAlloc(objcClass) && !isAppClass(objcClass)));
  return isAbstract;
}

const knownClasses = new Map<string, boolean>();

let allocSelectors: NativePointer[] | undefined;

function allocMethodsOf(objcClass: NativePointer): NativePointer[] {
  allocSelectors ??= ["alloc", "allocWithZone:"].map((name) => ObjC.selector(name));
  return allocSelectors.map((selector) => ObjC.api.class_getClassMethod(objcClass, selector));
}

// Another one than that of the root class, e.g. of NSObject.
function hasOwnAlloc(objcClass: NativePointer): boolean {
  let root = objcClass;
  for (let cls = root; !cls.isNull(); cls = ObjC.api.class_getSuperclass(cls)) root = cls;
  const inherited = allocMethodsOf(root);
  return allocMethodsOf(objcClass).some((method, i) => !method.equals(inherited[i]));
}
