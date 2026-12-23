import type { CallResult, SwiftObject } from "frida-swift-bridge";
import Swift, { isSwiftObject } from "frida-swift-bridge";
import type { Metadata } from "frida-swift-bridge/abi";
import { metadataOf } from "frida-swift-bridge/abi";
import { isInApp } from "../../appBundle";

// `isSwiftObject()` only accepts a `CallResult`, not the `unknown` values of hook callbacks.
export function isSwiftBridgeObject(value: unknown): value is SwiftObject {
  return isSwiftObject(value as CallResult);
}

// These can become objects too, but C structs then show less (an NSValue) than by their fields, and the text of a
// Notification has those of the objects in it, which can be ones of the app.
const DECODED_AS_SWIFT = /^((__C|CoreFoundation|CoreGraphics|Swift)\.|Foundation\.Notification$)/;
const bridgingByType = new Map<string, boolean>();

// The descriptor of `Swift._ObjectiveCBridgeable`.
const OBJC_BRIDGEABLE_PROTOCOL = "$ss21_ObjectiveCBridgeableMp";
let conformsToProtocol: NativeFunction<NativePointer, [NativePointerValue, NativePointerValue]> | undefined;

// Hooks need this while they are installed: a search of the type's methods takes up to 100 ms per type.
function conformsToObjcBridgeable(metadata: Metadata): boolean {
  conformsToProtocol ??= new NativeFunction(Module.getGlobalExportByName("swift_conformsToProtocol"), "pointer", ["pointer", "pointer"]);
  return !conformsToProtocol(metadata.handle, Module.getGlobalExportByName(OBJC_BRIDGEABLE_PROTOCOL)).isNull();
}

export function typeBridgesToObjc(typeName: string): boolean {
  if (!typeName || DECODED_AS_SWIFT.test(typeName)) return false;
  let result = bridgingByType.get(typeName);
  if (result === undefined) {
    try {
      const type = Swift.type(typeName);
      const metadata = type && metadataOf(type);
      // A type of the app would convert its values with code of the app.
      result = metadata !== null && !isInApp(metadata.description.handle) && conformsToObjcBridgeable(metadata);
    } catch {
      result = false;
    }
    bridgingByType.set(typeName, result);
  }
  return result;
}

// What a method returns can belong to its object, so it would be freed with it.
export const retainAutorelease = (object: NativePointer): NativePointer =>
  new NativeFunction(Module.getGlobalExportByName("objc_retainAutorelease"), "pointer", ["pointer"])(object);
