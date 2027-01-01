import ObjC from "frida-objc-bridge";
import { byAddress, cached, lazy } from "../../shared/cache";
import { isAppClass } from "./decoders/helpers/objcAppCode";

// Objective-C has no `abstract`. But if a class of iOS has its own `alloc`, the app mostly gets an object of a private subclass that has the
// code, e.g. `__NSArrayM`. To call it would be exact, but ends the app where it raises an exception, e.g. for NSJSONSerialization.
// An app has its own `alloc` for other reasons, e.g. for a singleton.
export const isAbstractClass = cached((objcClass: NativePointer) => hasOwnAlloc(objcClass) && !isAppClass(objcClass), byAddress);

const allocSelectors = lazy(() => ["alloc", "allocWithZone:"].map((name) => ObjC.selector(name)));

const allocMethodsOf = (objcClass: NativePointer): NativePointer[] =>
  allocSelectors().map((selector) => ObjC.api.class_getClassMethod(objcClass, selector));

// Another one than that of the root class, e.g. of NSObject.
function hasOwnAlloc(objcClass: NativePointer): boolean {
  let root = objcClass;
  for (let cls = root; !cls.isNull(); cls = ObjC.api.class_getSuperclass(cls)) root = cls;
  const inherited = allocMethodsOf(root);
  return allocMethodsOf(objcClass).some((method, i) => !method.equals(inherited[i]));
}
