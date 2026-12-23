import type { SwiftObject } from "frida-swift-bridge";
import { dynamicTypeOf, MetadataKind, metadataOf } from "frida-swift-bridge/abi";
import { hasClass } from "../../objc/decoders/objcClassInfo";
import { typeOfObject } from "../../objc/decoders/objcObjects";
import { unwrapInterceptorValue } from "../swiftBridgeWorkarounds";
import { isSwiftBridgeObject } from "./swiftBridging";
import { AnyValue, plainReaderOf, SwiftArray, SwiftData, SwiftHashTable } from "./swiftMemoryReaders";
import { nameOfType } from "./swiftMetadata";
import { isClassType, isObjcClassName } from "./swiftValueTypes";

// A value of Swift as a hook gets it: a number or a text of JavaScript, a class of swiftMemoryReaders.ts, the fields of a
// struct, or an object of the bridge. An Objective-C object is a pointer.
export type SwiftHookValue = unknown;

// An instance is an object of the bridge or, e.g. as a return value, its address.
export const addressOfInstance = (value: SwiftHookValue): NativePointer => (value instanceof NativePointer ? value : (value as SwiftObject).$handle);

export const classOfInstance = (value: SwiftHookValue): string => nameOfType(dynamicTypeOf(addressOfInstance(value)));

// Of a class of Swift or, e.g. behind `AnyObject`, of Objective-C.
export function typeOfInstance(value: SwiftHookValue): string {
  const address = addressOfInstance(value);
  if (!hasClass(address)) return "Swift.UnsafeRawPointer";
  const type = dynamicTypeOf(address);
  return type.kind === MetadataKind.ObjCClassWrapper ? typeOfObject(address) : nameOfType(type);
}

// The types of a value that only says what it has: the fields of a struct or an enum, or the elements of a tuple.
export const SOME_FIELDS = "some struct";
export const SOME_ELEMENTS = "some tuple";

const TYPES_OF_PRIMITIVES: Record<string, string> = { string: "Swift.String", boolean: "Swift.Bool", bigint: "Swift.Int128" };

// The type of a value whose declaration doesn't say it: one in `Any` or in a protocol, or one of a generic parameter.
export function typeOfValue(value: SwiftHookValue): string {
  if (value instanceof AnyValue) {
    if (isObjcClassName(value.type)) return typeOfObject(value.value as NativePointer);
    // `Any` has the type that the value was declared with, which can be a superclass.
    return isClassType(value.type) ? typeOfInstance(value.value) : value.type;
  }
  if (isSwiftBridgeObject(value)) return value.$kind === "object" ? typeOfInstance(value) : nameOfType(metadataOf(value.$type));
  if (value instanceof Int64) return "Swift.Int64";
  if (value instanceof UInt64) return "Swift.UInt64";
  if (value instanceof NativePointer) return "Swift.UnsafeRawPointer";
  if (value instanceof SwiftData) return "Foundation.Data";
  if (value instanceof SwiftArray) return `Swift.Array<${value.elementType}>`;
  if (value instanceof SwiftHashTable) {
    return value.valueType === undefined ? `Swift.Set<${value.keyType}>` : `Swift.Dictionary<${value.keyType}, ${value.valueType}>`;
  }
  if (typeof value === "number") return !Number.isInteger(value) ? "Swift.Double" : Math.abs(value) < 2 ** 32 ? "Swift.Int32" : "Swift.Int64";
  if (typeof value !== "object") return TYPES_OF_PRIMITIVES[typeof value];
  if (Array.isArray(value)) return SOME_ELEMENTS;
  return Object.keys(value as object).join() === "_str" ? "Swift.Character" : SOME_FIELDS;
}

// The value itself, without what says its type.
export function openedValue(value: SwiftHookValue): SwiftHookValue {
  if (value instanceof AnyValue) return unwrapInterceptorValue(value.value, value.type);
  if (!isSwiftBridgeObject(value)) return value;
  if (value.$kind === "object") return value.$handle;
  const read = plainReaderOf(metadataOf(value.$type));
  return read ? read(value.$handle) : value;
}
