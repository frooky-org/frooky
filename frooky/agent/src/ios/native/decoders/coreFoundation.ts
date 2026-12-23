import type { NativeObjects } from "../../../shared/native/decoders/nativeRegistry";
import { objcObjects, typeOfObject } from "../../objc/decoders/objcObjects";

export const CORE_FOUNDATION_TYPE = /^(CF|Sec)\w+Ref$/;

// The objects in a native hook. Those of Core Foundation are Objective-C objects at runtime, e.g. a CFDictionaryRef is an
// NSDictionary.
export const coreFoundation: NativeObjects = {
  ...objcObjects,
  isType: (type) => objcObjects.isType(type) || CORE_FOUNDATION_TYPE.test(type) || type === "id" || type === "IMP",
  runtimeType: (declared) => (declared === undefined || CORE_FOUNDATION_TYPE.test(declared) ? typeOfObject : undefined),
  classNamedBy: (declared) => (declared === "CFTypeRef" ? undefined : declared),
  // The `id` of a C function can be an object that isn't initialized yet or was just freed, so only its address is shown.
  contentOf: (type) => ({ ...objcObjects.contentOf(type), ...(type === "id" && { identity: objcObjects.identity }) }),
};
