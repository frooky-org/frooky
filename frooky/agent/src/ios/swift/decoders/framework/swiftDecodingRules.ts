import { enumerateFields, MetadataKind, metadataOf } from "frida-swift-bridge/abi";
import { cached } from "../../../../shared/cache";
import type { SliceCounts } from "../../../../shared/decoders/framework/decoderArgs";
import { SliceError } from "../../../../shared/decoders/framework/decoderArgs";
import { ObjectId } from "../../../../shared/decoders/framework/decodedValue";
import type { TypeRule } from "../../../../shared/decoders/framework/decoderTypes";
import type { ValueReaders } from "../../../../shared/decoders/framework/valueConverter";
import { readBytes, readNumbers } from "../../../../shared/native/decoders/helpers/nativeMemory";
import { hasOwnDescription } from "../../../objc/decoders/framework/objcDecodingRules";
import { description } from "../../../objc/decoders/helpers/objcValues";
import { readersOfObject } from "../../../objc/decoders/helpers/objcObjects";
import { isSwiftBridgeObject, PassedValue, unwrapInterceptorValue, withBridgedObject } from "../../swiftBridgeWorkarounds";
import { bridgesToObjc } from "../helpers/swiftBridging";
import { enumCaseAt, typeArgument, valueAt } from "../helpers/swiftMemoryReaders";
import { nameOfType } from "../helpers/swiftMetadata";
import { cTypeOfNumber, numberRule } from "../helpers/swiftNumbers";
import { EnumCaseDecoder } from "../swiftEnumCaseDecoder";
import { isBuiltInType } from "./swiftRegistry";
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
} from "../helpers/swiftValues";
import {
  baseTypeOf,
  isClassType,
  isFunctionType,
  isMetatype,
  metadataOfType,
  payloadTypesOf,
  storedFieldsOf,
  tupleElementsOf,
} from "../helpers/swiftValueTypes";

const ANY = "Any";

const BYTE_TYPES = new Set(["Swift.UInt8", "Swift.Int8"]);

// A value that a hook gets, or that is in another one, as the functions for its type take it. If only the value says its type,
// as one in `Any` does, the resolver opens it.
export function valueOfType(raw: unknown, type: string): unknown {
  const value = unwrapInterceptorValue(raw instanceof PassedValue ? raw.read(metadataOfType(type)) : raw, type);
  return isClosed(value) && ruleFor(baseTypeOf(type)) ? openedValue(value) : value;
}

// The values that only say what they have.
const UNNAMED: Record<string, TypeRule<unknown>> = {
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

const POINTER = /^Swift\.Unsafe(?:Mutable)?(?:RawPointer$|Pointer<(.+)>$)/;

export const isMemoryPointer = (type: string): boolean => POINTER.test(type);

// The memory that a pointer points to. Only a `slice` says how much of it the function uses: a number of elements, or of bytes
// for a raw pointer.
function pointerRule(type: string): TypeRule<unknown> {
  const elementType = POINTER.exec(type)![1] as string | undefined;
  const element = elementType === undefined ? undefined : metadataOfType(elementType);
  const isOfBytes = elementType === undefined || BYTE_TYPES.has(elementType);
  const stride = isOfBytes ? 1 : element?.typeLayout.stride;
  const partOf = (pointer: unknown, slice: SliceCounts | undefined) => {
    const length = slice?.length;
    if (length === undefined) throw new SliceError("a pointer of Swift needs 'slice.length'");
    return { start: (pointer as NativePointer).add((slice?.offset ?? 0) * stride!), length };
  };
  const numberType = elementType === undefined ? undefined : cTypeOfNumber(elementType);
  return {
    ...REFERENCE,
    ...(stride && {
      bytes: (pointer, limit, slice) => {
        const { start, length } = partOf(pointer, slice);
        return readBytes(start, length * stride, limit);
      },
    }),
    ...(element &&
      stride && {
        elementType,
        list: (pointer, limit, visit, slice) => {
          const { start, length } = partOf(pointer, slice);
          for (let i = 0; i < Math.min(length, limit); i++) visit(valueOfType(valueAt(element, start.add(i * stride)), elementType!), elementType);
          return length > limit;
        },
      }),
    ...(numberType && {
      numbers: (pointer, limit, slice) => {
        const { start, length } = partOf(pointer, slice);
        return [readNumbers(start, Math.min(length, limit), numberType), length > limit];
      },
    }),
  };
}

// How a pointer is decoded whose `slice` has a length: as in C, bytes as text or hex and everything else as a list.
export const slicedPointerDecoder = (type: string): string => (BYTE_TYPES.has(POINTER.exec(type)![1] ?? "Swift.UInt8") ? "bytes" : "elements");

// Every instance of a class is an object of Objective-C too, whose `-description` gives the text that the class has in Swift.
function instanceRule(type: string): TypeRule<unknown> {
  const metadata = metadataOfType(type);
  const classAndId = (value: unknown) => `${classOfInstance(value)}@${String(addressOfInstance(value))}`;
  return {
    decoder: metadata?.kind === MetadataKind.Class && hasOwnDescription(metadata.handle) ? "string" : "reference",
    text: (value, limit) => description(addressOfInstance(value), limit),
    classAndId,
    identity: (value) => new ObjectId(classAndId(value), String(addressOfInstance(value))),
  };
}

function tupleRule(elements: { label?: string; type: string }[]): TypeRule<unknown> {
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

function structRule(type: string): TypeRule<unknown> {
  const fields = storedFieldsOf(type);
  if (fields.length === 0) {
    const isEmpty = metadataOfType(type)!.typeLayout.size === 0;
    // Not every library says which fields a struct has.
    return { decoder: "reference", reference: (value) => (!isEmpty && isSwiftBridgeObject(value) ? addressText(value) : {}) };
  }
  // An OptionSet, e.g. `JSONEncoder.OutputFormatting`.
  const { number, bits, bitCount } = (fields.length === 1 && fields[0].name === "rawValue" && numberRule(fields[0].type)) || {};
  const rawValueOf = (value: unknown) => (isSwiftBridgeObject(value) ? fields[0].readAt(value.$handle) : (value as { rawValue: unknown }).rawValue);
  return {
    decoder: "fields",
    ...(number && { number: (value) => number(rawValueOf(value)), bitCount }),
    ...(bits && { bits: (value) => bits(rawValueOf(value)) }),
  };
}

function caseOf(value: unknown, type: string): { name: string; payload?: { type: string; value: unknown } } {
  if (typeof value === "string") return { name: value };
  if (isSwiftBridgeObject(value)) return enumCaseAt(metadataOf(value.$type), value.$handle);
  const [[name, payload]] = Object.entries(value as object);
  return { name, payload: { type: payloadTypesOf(type).get(name) ?? ANY, value: payload } };
}

const enumRule = (type: string, hasPayloads: boolean): TypeRule<unknown> => ({
  decoder: EnumCaseDecoder,
  text: (value) => {
    const { name, payload } = caseOf(value, type);
    return payload ? undefined : [name, false];
  },
  // A decoder for what is in a value fits no enum whose cases have nothing in them.
  ...(hasPayloads && {
    map: (value, _limit, visit) => {
      const { name, payload } = caseOf(value, type);
      if (!payload) return undefined;
      visit(name, unwrapInterceptorValue(payload.value, payload.type), payload.type);
      return false;
    },
  }),
});

// Of a type that is a class in Objective-C, e.g. a URL.
const bridgedText =
  (type: string, { text }: TypeRule<unknown>): NonNullable<ValueReaders<unknown>["text"]> =>
  (value, limit) =>
    withBridgedObject(value, type, (object) => readersOfObject(object).text!(object, limit)) ?? text?.(value, limit);

function structOrEnumRule(type: string): TypeRule<unknown> | undefined {
  const metadata = metadataOfType(type);
  if (metadata?.kind === MetadataKind.Struct) return structRule(type);
  if (metadata?.kind !== MetadataKind.Enum) return undefined;
  const cases = [...enumerateFields(metadata.description)];
  if (cases.length === 0) return REFERENCE;
  return enumRule(
    type,
    cases.some(({ mangledTypeName }) => mangledTypeName !== null),
  );
}

// A type with an entry of which nobody wants to see the fields. A hook file can still choose the one of a Date.
const isBuiltIn = (type: string): boolean => isBuiltInType(type) && type !== "Foundation.Date";

// The generic argument whose values a decoder for the elements gets.
const ELEMENT_ARGUMENT: Record<string, number> = { "Swift.Array": 0, "Swift.ContiguousArray": 0, "Swift.Set": 0, "Swift.Dictionary": 1 };
const ARRAY = /^Swift\.(Contiguous)?Array</;

// Undefined also for a generic parameter, e.g. of `[A]`, as only the array has the type of its elements.
function elementTypeOf(type: string): string | undefined {
  const argument = ELEMENT_ARGUMENT[type.replace(/<.*/, "")];
  const metadata = metadataOfType(type);
  if (argument === undefined || !metadata) return undefined;
  const elementType = nameOfType(typeArgument(metadata, argument));
  return ruleFor(baseTypeOf(elementType)) && elementType;
}

function builtInRule(type: string): TypeRule<unknown> {
  const elementType = elementTypeOf(type);
  const numberType = elementType !== undefined && ARRAY.test(type) ? cTypeOfNumber(elementType) : undefined;
  return { elementType, ...(numberType && { numbers: numbersOfArray(numberType) }) };
}

function createRule(type: string): TypeRule<unknown> | undefined {
  const elements = tupleElementsOf(type);
  if (elements) return tupleRule(elements);
  if (isFunctionType(type) || isMetatype(type)) return REFERENCE;
  if (isClassType(type)) return instanceRule(type);
  if (isBuiltIn(type)) return builtInRule(type);
  if (isMemoryPointer(type)) return pointerRule(type);
  const known = UNNAMED[type] ?? numberRule(guessedNumberType(type) ?? type);
  if (known) return known;

  const rule = structOrEnumRule(type);
  if (!rule || !bridgesToObjc(metadataOfType(type)!)) return rule;
  return { ...rule, decoder: typeof rule.decoder === "string" ? "string" : rule.decoder, text: bridgedText(type, rule) };
}

const rules = cached(createRule);

// How a value is decoded and read whose type frooky doesn't know by name, without its Optional: a number, a tuple by its elements, a
// struct by its fields, an enum by its case, and an object by its description, if it has one, or by its fields. Undefined for a
// type that doesn't say it, e.g. `Any`, or whose values are objects of Objective-C. Not kept for a type that can still load.
export const ruleFor = (type: string): TypeRule<unknown> | undefined => (metadataOfType(type) ? rules(type) : createRule(type));

// Whether a value has fields that say something, unlike e.g. `_guts` of a String.
export const hasFields = (type: string): boolean =>
  isClassType(type) || (metadataOfType(type)?.kind === MetadataKind.Struct && !isBuiltIn(type) && !isMemoryPointer(type) && !numberRule(type));
