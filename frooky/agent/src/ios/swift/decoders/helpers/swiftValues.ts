import type { SwiftObject } from "frida-swift-bridge";
import { dynamicTypeOf, MetadataKind, metadataOf } from "frida-swift-bridge/abi";
import { importedCKindOf } from "../../../native/decoders/helpers/importedCTypes";
import { utf8EncodeLimited } from "../../../../shared/bytes";
import { cached } from "../../../../shared/cache";
import { cutText } from "../../../../shared/utils";
import type { TypeRule } from "../../../../shared/decoders/framework/decoderTypes";
import type { ValueReaders } from "../../../../shared/decoders/framework/valueConverter";
import type { FridaFundamentalType } from "../../../../shared/native/decoders/helpers/nativeFridaType";
import { hasClass } from "../../../objc/decoders/helpers/objcClassInfo";
import { readersOfObject, typeOfObject } from "../../../objc/decoders/helpers/objcObjects";
import { isoTimeOf } from "../../../objc/decoders/helpers/objcValues";
import { isSwiftBridgeObject, SwiftArray, SwiftHashTable, unwrapInterceptorValue, unwrapSwiftCharacter } from "../../swiftBridgeWorkarounds";
import { unwrapOptionalTypeDeclaration } from "../../swiftTypeNames";
import { AnyValue, plainReaderOf, SwiftData } from "./swiftMemoryReaders";
import { nameOfType } from "./swiftMetadata";
import { isClassType, isObjcClassName } from "./swiftValueTypes";

// A value of Swift as a hook gets it: a number or a text of JavaScript, a class of swiftMemoryReaders.ts, the fields of a
// struct, or an object of the bridge. An Objective-C object is a pointer.
export type SwiftHookValue = unknown;

// An instance is an object of the bridge or, e.g. as a return value, its address.
export const addressOfInstance = (value: SwiftHookValue): NativePointer => (value instanceof NativePointer ? value : (value as SwiftObject).$handle);

export const classOfInstance = (value: SwiftHookValue): string => nameOfType(dynamicTypeOf(addressOfInstance(value)));

// Of an address that isn't one of an object.
export const NO_OBJECT = "Swift.UnsafeRawPointer";

// Of a class of Swift or, e.g. behind `AnyObject`, of Objective-C.
export function typeOfInstance(value: SwiftHookValue): string {
  const address = addressOfInstance(value);
  if (!hasClass(address)) return NO_OBJECT;
  const type = dynamicTypeOf(address);
  return type.kind === MetadataKind.ObjCClassWrapper ? typeOfObject(address) : nameOfType(type);
}

// The types of a value that only says what it has: the fields of a struct or an enum, the elements of a tuple, a number or
// a pointer, whose real type can be another one. They choose the decoder, but events don't show them.
const GUESSED = "some ";
export const SOME_FIELDS = `${GUESSED}struct`;
export const SOME_ELEMENTS = `${GUESSED}tuple`;
export const isGuessedType = (type: string): boolean => type.startsWith(GUESSED);
export const guessedNumberType = (type: string): string | undefined => (isGuessedType(type) ? type.slice(GUESSED.length) : undefined);

const TYPES_OF_PRIMITIVES: Record<string, string> = { string: "Swift.String", boolean: "Swift.Bool", bigint: `${GUESSED}Swift.Int128` };

const typeOfNumber = (value: number): string =>
  !Number.isInteger(value) ? "Swift.Double" : Math.abs(value) < 2 ** 32 ? "Swift.Int32" : "Swift.Int64";

// The type of a value whose declaration doesn't say it: one in `Any` or in a protocol, or one of a generic parameter.
export function typeOfValue(value: SwiftHookValue): string {
  if (value instanceof AnyValue) {
    if (isObjcClassName(value.type) || importedCKindOf(value.type) === "object") return typeOfObject(value.value as NativePointer);
    // `Any` has the type that the value was declared with, which can be a superclass.
    return isClassType(value.type) ? typeOfInstance(value.value) : value.type;
  }
  if (isSwiftBridgeObject(value)) return value.$kind === "object" ? typeOfInstance(value) : nameOfType(metadataOf(value.$type));
  if (value instanceof Int64 || value instanceof UInt64) return `${GUESSED}Swift.Int64`;
  if (value instanceof NativePointer) return `${GUESSED}Swift.UnsafeRawPointer`;
  if (value instanceof SwiftData) return "Foundation.Data";
  if (value instanceof SwiftArray) return `Swift.Array<${value.elementType}>`;
  if (value instanceof SwiftHashTable) {
    return value.valueType === undefined ? `Swift.Set<${value.keyType}>` : `Swift.Dictionary<${value.keyType}, ${value.valueType}>`;
  }
  if (typeof value === "number") return GUESSED + typeOfNumber(value);
  if (typeof value !== "object") return TYPES_OF_PRIMITIVES[typeof value];
  if (Array.isArray(value)) return SOME_ELEMENTS;
  return Object.keys(value as object).join() === "_str" ? "Swift.Character" : SOME_FIELDS;
}

export const isClosed = (value: SwiftHookValue): boolean => value instanceof AnyValue || isSwiftBridgeObject(value);

// The value itself, without what says its type.
export function openedValue(value: SwiftHookValue): SwiftHookValue {
  if (value instanceof AnyValue) return unwrapInterceptorValue(value.value, value.type);
  if (!isSwiftBridgeObject(value)) return value;
  if (value.$kind === "object") return value.$handle;
  const read = plainReaderOf(metadataOf(value.$type));
  return read ? read(value.$handle) : value;
}

// How the values of the types in swiftRegistry.ts are read.

type Read<TName extends "list" | "map" | "text" | "bytes" | "numbers"> = NonNullable<ValueReaders<unknown>[TName]>;

const textReaders = (textOf: (value: unknown) => string): ValueReaders<unknown> => ({
  isText: true,
  text: (value, limit) => cutText(textOf(value), limit),
  bytes: (value, limit) => utf8EncodeLimited(textOf(value), limit),
});

export const stringReaders = textReaders((value) => value as string);
export const characterReaders = textReaders((value) => unwrapSwiftCharacter(value)!);
export const dataBytes: Read<"bytes"> = (value, limit) => (value as SwiftData).bytes(limit);

// Of a digest of CryptoKit, which stores the bytes in numbers of 64 bits. That of SHA-1 doesn't fill the last one.
export const digestBytes =
  (length: number): Read<"bytes"> =>
  (value, limit) => {
    const words = isSwiftBridgeObject(value)
      ? new BigUint64Array(value.$handle.readByteArray(Math.ceil(length / 8) * 8)!)
      : BigUint64Array.from((value as { bytes: unknown[] }).bytes, (word) => BigInt(String(word)));
    return [new Uint8Array(words.buffer, 0, Math.min(length, limit)), length > limit];
  };

export const isoTime: Read<"text"> = (value) => [isoTimeOf(typeof value === "number" ? value : (value as { _time: number })._time), false];

const itself = (value: unknown) => value;

// Of an element of a collection, whose readers only leave its Optional in it.
const elementReader = cached((type) =>
  unwrapOptionalTypeDeclaration(type) === undefined ? itself : (value: unknown) => unwrapInterceptorValue(value, type),
);

export const elementsOfArray: Read<"list"> = (value, limit, visit) => {
  const array = value as SwiftArray;
  if (array.objcArray) return readersOfObject(array.objcArray).list!(array.objcArray, limit, visit);
  const { elementType } = array;
  const read = elementReader(elementType);
  for (const element of array.elements(limit)) visit(read(element), elementType);
  return array.count > limit;
};

export const bytesOfArray: Read<"bytes"> = (value, limit) => (value as SwiftArray).bytes(limit);

export const numbersOfArray =
  (type: FridaFundamentalType): Read<"numbers"> =>
  (value, limit) =>
    (value as SwiftArray).numbers(type, limit);

export const elementsOfSet: Read<"list"> = (value, limit, visit) => {
  const set = value as SwiftHashTable;
  if (set.objcCollection) return readersOfObject(set.objcCollection).list!(set.objcCollection, limit, visit);
  const { keyType } = set;
  const read = elementReader(keyType);
  for (const [element] of set.entries(limit)) visit(read(element), keyType);
  return set.count > limit;
};

export const entriesOfDictionary: Read<"map"> = (value, limit, visit) => {
  const dictionary = value as SwiftHashTable;
  const { objcCollection, keyType, valueType } = dictionary;
  if (objcCollection) return readersOfObject(objcCollection).map!(objcCollection, limit, visit);
  const [readKey, read] = [keyType, valueType!].map(elementReader);
  for (const [key, element] of dictionary.entries(limit)) visit(readKey(key), read(element), valueType, keyType);
  return dictionary.count > limit;
};

// The address of a class instance or a raw pointer, or of the code of a closure.
export function addressText(value: unknown): string {
  if (value instanceof NativePointer) return value.toString();
  if (isSwiftBridgeObject(value)) return value.$handle.toString();
  const { function: code } = value as { function?: NativePointer };
  if (code) return code.toString();
  // A pointer that the bridge has read, see issue 7 in swiftBridgeWorkarounds.ts.
  return typeof value === "object" ? "unknown address" : String(value);
}

export const REFERENCE: TypeRule<unknown> = { decoder: "reference", reference: addressText };
