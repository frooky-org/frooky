import type { Metadata } from "frida-swift-bridge/abi";
import { typeName } from "frida-swift-bridge/abi";
import { cached, lazy } from "../../../../shared/cache";
import { isInApp } from "../../../appBundle";

// These can become objects too, but C structs then show less (an NSValue) than by their fields, and the text of a
// Notification has those of the objects in it, which can be ones of the app.
const DECODED_AS_SWIFT = /^((__C|CoreFoundation|CoreGraphics|Swift)\.|Foundation\.Notification$)/;

// The descriptor of `Swift._ObjectiveCBridgeable`.
const OBJC_BRIDGEABLE_PROTOCOL = "$ss21_ObjectiveCBridgeableMp";

const conformsToProtocol = lazy(
  () => new NativeFunction(Module.getGlobalExportByName("swift_conformsToProtocol"), "pointer", ["pointer", "pointer"]),
);

// Hooks need this while they are installed: a search of the type's methods takes up to 100 ms per type.
export const bridgesToObjc = cached(
  (type: Metadata): boolean => {
    try {
      // A type of the app would convert its values with code of the app.
      if (DECODED_AS_SWIFT.test(typeName(type)) || isInApp(type.description.handle)) return false;
      return !conformsToProtocol()(type.handle, Module.getGlobalExportByName(OBJC_BRIDGEABLE_PROTOCOL)).isNull();
    } catch {
      // Only a struct and an enum have a description.
      return false;
    }
  },
  { keyOf: ({ handle }) => handle.toString() },
);

// What a method returns can belong to its object, so it would be freed with it.
export const retainAutorelease = new NativeFunction(Module.getGlobalExportByName("objc_retainAutorelease"), "pointer", ["pointer"]);
