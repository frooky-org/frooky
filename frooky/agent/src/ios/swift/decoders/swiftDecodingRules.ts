import { enumerateFields, MetadataKind, metadataOf } from "frida-swift-bridge/abi";
import { ObjectId } from "../../../shared/decoders/decodedValue";
import type { DecoderFactory, TypeEntry } from "../../../shared/decoders/decoderTypes";
import { mapDecoder } from "../../../shared/decoders/elementsDecoder";
import { addressHashCode } from "../../../shared/utils";
import { hasOwnDescription } from "../../objc/decoders/objcDecodingRules";
import { description } from "../../objc/decoders/helpers/objcValues";
import { entryOfObject } from "../../objc/decoders/helpers/objcObjects";
import { isSwiftBridgeObject, unwrapInterceptorValue, withBridgedObject } from "../swiftBridgeWorkarounds";
import { typeBridgesToObjc } from "./helpers/swiftBridging";
import { enumCaseAt, typeArgument } from "./helpers/swiftMemoryReaders";
import { nameOfType } from "./helpers/swiftMetadata";
import { cTypeOfNumber, numberEntry } from "./helpers/swiftNumbers";
import { settingsOf } from "./swiftRegistry";
import {
  addressOfInstance,
  addressText,
  classOfInstance,
  guessedNumberType,
  isClosed,
  numbersOfArray,
  openedValue,
  REFERENCE,
  SOME_ELEMENTS,
  SOME_FIELDS,
} from "./helpers/swiftValues";
import {
  baseTypeOf,
  cachedByType,
  isClassType,
  isFunctionType,
  metadataOfType,
  payloadTypesOf,
  storedFieldsOf,
  tupleElementsOf,
} from "./helpers/swiftValueTypes";

const ANY = "Any";

// A value that a hook gets, or that is in another one, as the functions for its type take it. If only the value says its type,
// as one in `Any` does, the resolver opens it.
export function valueOfType(raw: unknown, type: string): unknown {
  const value = unwrapInterceptorValue(raw, type);
  return isClosed(value) && ruleFor(baseTypeOf(type)) ? openedValue(value) : value;
}

// The values that only say what they have.
const UNNAMED: Record<string, TypeEntry<unknown>> = {
  [SOME_FIELDS]: {
    decoder: "elements",
    map: (value, limit, visit) => {
      const fields = Object.entries(value as object);
      for (const [name, field] of fields.slice(0, limit)) visit(name, field, ANY);
      return fields.length > limit;
    },
  },
  [SOME_ELEMENTS]: {
    decoder: "elements",
    list: (value, limit, visit) => {
      const elements = value as unknown[];
      for (const element of elements.slice(0, limit)) visit(element, ANY);
      return elements.length > limit;
    },
  },
};

// Every instance of a class is an object of Objective-C too, whose `-description` gives the text that the class has in Swift.
function instanceRule(type: string): TypeEntry<unknown> {
  const metadata = metadataOfType(type);
  return {
    decoder: metadata?.kind === MetadataKind.Class && hasOwnDescription(metadata.handle) ? "string" : "fields",
    text: (value, limit) => description(addressOfInstance(value), limit),
    reference: (value) => `${classOfInstance(value)}@${addressHashCode(addressOfInstance(value))}`,
    identity: (value) => new ObjectId(classOfInstance(value), addressHashCode(addressOfInstance(value))),
  };
}

function tupleRule(elements: { label?: string; type: string }[]): TypeEntry<unknown> {
  const visitAll = (value: unknown, limit: number, visit: (element: unknown, i: number) => void) => {
    (value as unknown[]).slice(0, limit).forEach((element, i) => visit(valueOfType(element, elements[i].type), i));
    return elements.length > limit;
  };
  if (elements.length === 0 || elements.some(({ label }) => label === undefined)) {
    return { decoder: "elements", list: (value, limit, visit) => visitAll(value, limit, (element, i) => visit(element, elements[i].type)) };
  }
  return {
    decoder: "elements",
    map: (value, limit, visit) => visitAll(value, limit, (element, i) => visit(elements[i].label!, element, elements[i].type)),
  };
}

function structRule(type: string): TypeEntry<unknown> {
  const fields = storedFieldsOf(type);
  if (fields.length === 0) {
    const isEmpty = metadataOfType(type)!.typeLayout.size === 0;
    // Not every library says which fields a struct has.
    return { decoder: "reference", reference: (value) => (!isEmpty && isSwiftBridgeObject(value) ? addressText(value) : {}) };
  }
  // An OptionSet, e.g. `JSONEncoder.OutputFormatting`.
  const { number, bits } = (fields.length === 1 && fields[0].name === "rawValue" && numberEntry(fields[0].type)) || {};
  const rawValueOf = (value: unknown) => (isSwiftBridgeObject(value) ? fields[0].readAt(value.$handle) : (value as { rawValue: unknown }).rawValue);
  return {
    decoder: "fields",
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

// By the name of its case or, if this one has a payload, by both.
const enumCase: DecoderFactory = (context) => {
  const nameAndPayload = mapDecoder(context)!;
  return (value) => context.entry.text!(value, context.settings.maxLength) ?? nameAndPayload(value);
};

const enumRule = (type: string): TypeEntry<unknown> => ({
  decoder: { enumCase },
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
  (type: string, { text }: TypeEntry<unknown>): NonNullable<TypeEntry<unknown>["text"]> =>
  (value, limit) =>
    withBridgedObject(value, type, (object) => entryOfObject(object).text!(object, limit)) ?? text?.(value, limit);

function structOrEnumRule(type: string): TypeEntry<unknown> | undefined {
  const metadata = metadataOfType(type);
  if (metadata?.kind === MetadataKind.Struct) return structRule(type);
  if (metadata?.kind !== MetadataKind.Enum) return undefined;
  const hasCases = !enumerateFields(metadata.description).next().done;
  return hasCases ? enumRule(type) : REFERENCE;
}

// A type with an entry of which nobody wants to see the fields. A hook file can still choose the one of a Date.
const isBuiltIn = (type: string): boolean => settingsOf(type) !== undefined && type !== "Foundation.Date";

// The generic argument whose values a decoder for the elements gets.
const ELEMENT_ARGUMENT: Record<string, number> = { "Swift.Array": 0, "Swift.ContiguousArray": 0, "Swift.Set": 0, "Swift.Dictionary": 1 };
const ARRAY = /^Swift\.(Contiguous)?Array</;

function elementTypeOf(type: string): string | undefined {
  const argument = ELEMENT_ARGUMENT[type.replace(/<.*/, "")];
  if (argument === undefined) return undefined;
  const elementType = nameOfType(typeArgument(metadataOfType(type)!, argument));
  return ruleFor(baseTypeOf(elementType)) && elementType;
}

function builtInRule(type: string): TypeEntry<unknown> {
  const elementType = elementTypeOf(type);
  const numberType = elementType !== undefined && ARRAY.test(type) ? cTypeOfNumber(elementType) : undefined;
  return { elementType, ...(numberType && { numbers: numbersOfArray(numberType) }) };
}

// How a value is shown whose type has no entry in swiftRegistry.ts, without its Optional: a number, a tuple by its elements, a
// struct by its fields, an enum by its case, and an object by its description, if it has one, or by its fields. Undefined for a
// type that doesn't say it, e.g. `Any`, or whose values are objects of Objective-C.
export const ruleFor: (type: string) => TypeEntry<unknown> | undefined = cachedByType((type) => {
  const elements = tupleElementsOf(type);
  if (elements) return tupleRule(elements);
  if (isFunctionType(type)) return REFERENCE;
  if (isClassType(type)) return instanceRule(type);
  if (isBuiltIn(type)) return builtInRule(type);
  const known = UNNAMED[type] ?? numberEntry(guessedNumberType(type) ?? type);
  if (known) return known;

  const rule = structOrEnumRule(type);
  if (!rule || !typeBridgesToObjc(type)) return rule;
  return { ...rule, decoder: typeof rule.decoder === "string" ? "string" : rule.decoder, text: bridgedText(type, rule) };
});

// Whether a value has fields that say something, unlike e.g. `_guts` of a String.
export const hasFields = (type: string): boolean =>
  isClassType(type) || (metadataOfType(type)?.kind === MetadataKind.Struct && !isBuiltIn(type) && !numberEntry(type));
