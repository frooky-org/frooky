import { enumerateFields, MetadataKind, metadataOf } from "frida-swift-bridge/abi";
import { truncateUtf8String, utf8EncodeLimited } from "../../../shared/bytes";
import { ObjectId } from "../../../shared/decoders/decodedValue";
import type { Content } from "../../../shared/decoders/valueReader";
import { addressHashCode } from "../../../shared/utils";
import { description } from "../../objc/decoders/objcContents";
import { hasOwnDescription, objcObjects, typeOfObject } from "../../objc/decoders/objcObjects";
import { unwrapInterceptorValue, unwrapSwiftCharacter } from "../swiftBridgeWorkarounds";
import { unwrapOptionalTypeDeclaration } from "../swiftTypeNames";
import { isSwiftBridgeObject, typeBridgesToObjc, withBridgedObject } from "./swiftBridging";
import type { SwiftArray, SwiftData, SwiftHashTable } from "./swiftMemoryReaders";
import { enumCaseAt, typeArgument } from "./swiftMemoryReaders";
import { nameOfType } from "./swiftMetadata";
import { numberContent } from "./swiftNumbers";
import { addressOfInstance, classOfInstance, openedValue, SOME_ELEMENTS, SOME_FIELDS } from "./swiftValues";
import {
  baseTypeOf,
  cachedByType,
  isClassType,
  isFunctionType,
  metadataOfType,
  payloadTypesOf,
  storedFieldsOf,
  tupleElementsOf,
} from "./swiftValueTypes";

type View<TName extends "list" | "map" | "text"> = NonNullable<Content<unknown>[TName]>;

const ANY = "Any";
// A value that a hook gets, or that is in another one, as the views of its type take it. If only the value says its type, as
// one in `Any` does, the lookup opens it.
export function valueOfType(raw: unknown, type: string): unknown {
  const value = unwrapInterceptorValue(raw, type);
  return contentOf(baseTypeOf(type)) ? openedValue(value) : value;
}

const itself = (value: unknown) => value;

// Of an element of a collection, whose readers only leave its Optional in it.
const elementReader = cachedByType((type) =>
  unwrapOptionalTypeDeclaration(type) === undefined ? itself : (value: unknown) => unwrapInterceptorValue(value, type),
);

const textContent = (textOf: (value: unknown) => string): Content<unknown> => ({
  shows: "text",
  text: (value, limit) => truncateUtf8String(textOf(value), limit),
  bytes: (value, limit) => utf8EncodeLimited(textOf(value), limit),
});

// Seconds between 1970 and 2001, where a Date starts.
const REFERENCE_DATE = 978_307_200;

const isoTime: View<"text"> = (value) => {
  const seconds = typeof value === "number" ? value : (value as { _time: number })._time;
  const date = new Date((seconds + REFERENCE_DATE) * 1000);
  return Number.isNaN(date.getTime()) ? String(seconds) : date.toISOString();
};

const elementsOfArray: View<"list"> = (value, limit, visit) => {
  const array = value as SwiftArray;
  if (array.objcArray) return objcObjects.contentOf(typeOfObject(array.objcArray)).list!(array.objcArray, limit, visit);
  const { elementType } = array;
  const read = elementReader(elementType);
  for (const element of array.elements(limit)) visit(read(element), elementType);
  return array.count > limit;
};

const elementsOfSet: View<"list"> = (value, limit, visit) => {
  const set = value as SwiftHashTable;
  if (set.objcCollection) return objcObjects.contentOf(typeOfObject(set.objcCollection)).list!(set.objcCollection, limit, visit);
  const { keyType } = set;
  const read = elementReader(keyType);
  for (const [element] of set.entries(limit)) visit(read(element), keyType);
  return set.count > limit;
};

const entriesOfDictionary: View<"map"> = (value, limit, visit) => {
  const dictionary = value as SwiftHashTable;
  const { objcCollection, keyType, valueType } = dictionary;
  if (objcCollection) return objcObjects.contentOf(typeOfObject(objcCollection)).map!(objcCollection, limit, visit);
  const [readKey, read] = [keyType, valueType!].map(elementReader);
  for (const [key, element] of dictionary.entries(limit)) visit(readKey(key), read(element), valueType, keyType);
  return dictionary.count > limit;
};

// The generic argument whose values a decoder for the elements gets.
const COLLECTIONS: Record<string, { argument: number; content: Content<unknown> }> = {
  "Swift.Array": { argument: 0, content: { shows: "list", list: elementsOfArray } },
  "Swift.ContiguousArray": { argument: 0, content: { shows: "list", list: elementsOfArray } },
  "Swift.Set": { argument: 0, content: { shows: "list", list: elementsOfSet } },
  "Swift.Dictionary": { argument: 1, content: { shows: "map", map: entriesOfDictionary } },
};

// The address of a class instance or a raw pointer, or of the code of a closure.
function addressText(value: unknown): string {
  if (value instanceof NativePointer) return value.toString();
  if (isSwiftBridgeObject(value)) return value.$handle.toString();
  const { function: code } = value as { function?: NativePointer };
  return String(code ?? value);
}

export const REFERENCE: Content<unknown> = { shows: "reference", reference: addressText };

const CONTENTS: Record<string, Content<unknown>> = {
  "Swift.String": textContent((value) => value as string),
  "Swift.Character": textContent((value) => unwrapSwiftCharacter(value)!),
  "Swift.OpaquePointer": REFERENCE,
  "Swift.UnsafeRawPointer": REFERENCE,
  "Swift.UnsafeMutableRawPointer": REFERENCE,
  "Foundation.Data": { shows: "bytes", bytes: (value, limit) => (value as SwiftData).bytes(limit) },
  [SOME_FIELDS]: {
    shows: "map",
    map: (value, limit, visit) => {
      const fields = Object.entries(value as object);
      for (const [name, field] of fields.slice(0, limit)) visit(name, field, ANY);
      return fields.length > limit;
    },
  },
  [SOME_ELEMENTS]: {
    shows: "list",
    list: (value, limit, visit) => {
      const elements = value as unknown[];
      for (const element of elements.slice(0, limit)) visit(element, ANY);
      return elements.length > limit;
    },
  },
};

// Every instance of a class is an object of Objective-C too, whose `-description` gives the text that the class has in Swift.
function instanceContent(type: string): Content<unknown> {
  const metadata = metadataOfType(type);
  return {
    shows: metadata?.kind === MetadataKind.Class && hasOwnDescription(metadata.handle) ? ["text", "fields"] : "fields",
    text: (value, limit) => description(addressOfInstance(value), limit),
    reference: (value) => `${classOfInstance(value)}@${addressHashCode(addressOfInstance(value))}`,
    identity: (value) => new ObjectId(classOfInstance(value), addressHashCode(addressOfInstance(value))),
  };
}

function tupleContent(elements: { label?: string; type: string }[]): Content<unknown> {
  const visitAll = (value: unknown, limit: number, visit: (element: unknown, i: number) => void) => {
    (value as unknown[]).slice(0, limit).forEach((element, i) => visit(valueOfType(element, elements[i].type), i));
    return elements.length > limit;
  };
  if (elements.length === 0 || elements.some(({ label }) => label === undefined)) {
    return { shows: "list", list: (value, limit, visit) => visitAll(value, limit, (element, i) => visit(element, elements[i].type)) };
  }
  return {
    shows: "map",
    map: (value, limit, visit) => visitAll(value, limit, (element, i) => visit(elements[i].label!, element, elements[i].type)),
  };
}

function structContent(type: string): Content<unknown> {
  const fields = storedFieldsOf(type);
  if (fields.length === 0) {
    const isEmpty = metadataOfType(type)!.typeLayout.size === 0;
    // Not every library says which fields a struct has.
    return { shows: "reference", reference: (value) => (!isEmpty && isSwiftBridgeObject(value) ? addressText(value) : {}) };
  }
  // An OptionSet, e.g. `JSONEncoder.OutputFormatting`.
  const { number, bits } = (fields.length === 1 && fields[0].name === "rawValue" && numberContent(fields[0].type)) || {};
  const rawValueOf = (value: unknown) => (isSwiftBridgeObject(value) ? fields[0].readAt(value.$handle) : (value as { rawValue: unknown }).rawValue);
  return {
    shows: "fields",
    ...(number && { number: (value) => number(rawValueOf(value)) }),
    ...(bits && { bits: (value) => bits(rawValueOf(value)) }),
  };
}

function caseOf(value: unknown, type: string): { name: string; payload?: { type: string; value: unknown } } {
  if (typeof value === "string") return { name: value };
  if (isSwiftBridgeObject(value)) return enumCaseAt(metadataOf(value.$type), value.$handle);
  const [[name, payload]] = Object.entries(value as object);
  return { name, payload: { type: payloadTypesOf(type).get(name) ?? ANY, value: payload } };
}

const enumContent = (type: string): Content<unknown> => ({
  shows: ["text", "map"],
  text: (value) => {
    const { name, payload } = caseOf(value, type);
    return payload ? undefined : name;
  },
  map: (value, _limit, visit) => {
    const { name, payload } = caseOf(value, type);
    if (!payload) return undefined;
    visit(name, unwrapInterceptorValue(payload.value, payload.type), payload.type);
    return false;
  },
});

// Of a type that is a class in Objective-C, e.g. a URL.
const bridgedText =
  (type: string, { text }: Content<unknown>): View<"text"> =>
  (value, limit) =>
    withBridgedObject(value, type, (object) => objcObjects.contentOf(typeOfObject(object)).text!(object, limit)) ?? text?.(value, limit);

function structOrEnumContent(type: string): Content<unknown> | undefined {
  const metadata = metadataOfType(type);
  if (metadata?.kind === MetadataKind.Struct) return structContent(type);
  if (metadata?.kind !== MetadataKind.Enum) return undefined;
  const hasCases = !enumerateFields(metadata.description).next().done;
  return hasCases ? enumContent(type) : REFERENCE;
}

function collectionContent(type: string): Content<unknown> | undefined {
  const metadata = metadataOfType(type);
  const collection = metadata?.kind === MetadataKind.Struct ? COLLECTIONS[metadata.description.fullTypeName ?? ""] : undefined;
  if (!collection) return undefined;
  const elementType = nameOfType(typeArgument(metadata!, collection.argument));
  return { ...collection.content, ...(contentOf(baseTypeOf(elementType)) && { elementType }) };
}

// How the values of a type are read, without its Optional. Undefined for a type that doesn't say it, e.g. `Any`, or whose
// values are objects of Objective-C.
export const contentOf: (type: string) => Content<unknown> | undefined = cachedByType((type) => {
  const elements = tupleElementsOf(type);
  if (elements) return tupleContent(elements);
  if (isFunctionType(type)) return REFERENCE;
  if (isClassType(type)) return instanceContent(type);
  const known = CONTENTS[type] ?? numberContent(type) ?? collectionContent(type);
  if (known) return known;

  const content = structOrEnumContent(type);
  if (content && type === "Foundation.Date") return { ...content, text: isoTime };
  if (!content || !typeBridgesToObjc(type)) return content;
  return { ...content, shows: ["text" as const, content.shows].flat(), text: bridgedText(type, content) };
});
