import ObjC from "frida-objc-bridge";
import type { TypeEntry } from "../../../shared/decoders/decoderTypes";
import { addressHashCode } from "../../../shared/utils";
import { identity, infoOf, nameOfClass, shownName } from "./helpers/objcClassInfo";
import { description } from "./helpers/objcValues";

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

// How an object is shown whose class has no entry in objcRegistry.ts: by a `-description` of its own, or by its fields.
export function ruleFor(type: string): TypeEntry<NativePointer> {
  const info = infoOf(type);
  if (info) {
    return {
      decoder: hasOwnDescription(info.handle) ? "string" : "fields",
      text: description,
      reference: (object) => `${shownName(info)}@${addressHashCode(object)}`,
      identity,
    };
  }
  if (type === "SEL") return { decoder: "string", text: (selector) => ObjC.selectorAsString(selector) };
  if (type === "Class") return { decoder: "string", text: nameOfClass, identity };
  return { decoder: "reference", reference: (value) => value.toString() };
}
