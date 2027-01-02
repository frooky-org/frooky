import ObjC from "frida-objc-bridge";
import { lazy } from "../../../../shared/cache";
import type { TypeRule } from "../../../../shared/decoders/framework/decoderTypes";
import { identity, infoOf, nameOfClass, shownName } from "../helpers/objcClassInfo";
import { description } from "../helpers/objcValues";

const SWIFT_ROOT_CLASS = "_TtCs12_SwiftObject";
// The descriptors of `CustomStringConvertible` and `CustomDebugStringConvertible`.
const PROTOCOLS_WITH_TEXT = ["$ss23CustomStringConvertibleMp", "$ss28CustomDebugStringConvertibleMp"];

const conformsToProtocol = lazy(
  () => new NativeFunction(Module.getGlobalExportByName("swift_conformsToProtocol"), "pointer", ["pointer", "pointer"]),
);

const hasTextInSwift = (objcClass: NativePointer): boolean =>
  PROTOCOLS_WITH_TEXT.some((protocol) => !conformsToProtocol()(objcClass, Module.getGlobalExportByName(protocol)).isNull());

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

// How an object is decoded and read whose class frooky doesn't know by name: by a `-description` of its own, or by its class and address.
export function ruleFor(type: string): TypeRule<NativePointer> {
  const info = infoOf(type);
  if (info) {
    return {
      decoder: hasOwnDescription(info.handle) ? "string" : "reference",
      text: description,
      classAndId: (object) => `${shownName(info)}@${String(object)}`,
      identity,
    };
  }
  if (type === "SEL") return { decoder: "string", text: (selector) => [ObjC.selectorAsString(selector), false] };
  if (type === "Class") return { decoder: "string", text: (objcClass) => [nameOfClass(objcClass), false], identity };
  return { decoder: "reference", reference: (value) => value.toString() };
}
