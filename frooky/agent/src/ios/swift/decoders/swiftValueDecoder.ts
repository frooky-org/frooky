import type { SwiftObject } from "frida-swift-bridge";
import { metadataOf } from "frida-swift-bridge/abi";
import { truncateUtf8String } from "../../../shared/bytes";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { childSettings, expansionLimit } from "../../../shared/decoders/recursiveDecoder";
import type { DecoderSettings } from "../../../shared/frookySettings";
import { addEntry } from "../../../shared/utils";
import { importedCKindOf } from "../../importedCTypes";
import { decodeObject } from "../../objc/decoders/objcObjectDecoder";
import { unwrapInterceptorValue, unwrapSwiftCharacter } from "../swiftBridgeWorkarounds";
import { bridgedObject, bridgedSnapshotFields, isSwiftBridgeObject } from "./swiftBridging";
import { plainReaderOf, SwiftArray, SwiftData, SwiftHashTable } from "./swiftMemoryReaders";
import { extractSingleNumberField } from "./swiftNumbers";
import { decodeData } from "./swiftTextAndData";
import { baseTypeOf, isFunctionType, isObjcClassName, memberTypesOf, tupleElementsOf } from "./swiftValueTypes";

export type SwiftHookValue = unknown;

// Seconds between Unix epoch (1970) and Foundation's reference date (2001).
const REFERENCE_DATE_SECONDS = 978307200;

function formatDateSeconds(seconds: number): string | number {
  const date = new Date((seconds + REFERENCE_DATE_SECONDS) * 1000);
  return Number.isNaN(date.getTime()) ? seconds : date.toISOString();
}

function decodeArray(array: SwiftArray, settings: DecoderSettings): unknown {
  const marker = expansionLimit(settings);
  if (marker !== null) return marker;
  if (array.objcArray) return decodeObject(array.objcArray, settings).value;
  const { maxItems } = settings;
  const elementSettings = childSettings(settings);
  const elements = array.elements(maxItems).map((element) => decodeSwiftValue(element, array.elementType, elementSettings));
  if (array.count > maxItems) elements.push(`[truncated at ${maxItems}]`);
  return elements;
}

function decodeHashTable(table: SwiftHashTable, settings: DecoderSettings): unknown {
  const marker = expansionLimit(settings);
  if (marker !== null) return marker;
  if (table.objcCollection) return decodeObject(table.objcCollection, settings).value;
  const { maxItems } = settings;
  const { keyType, valueType } = table;
  const elementSettings = childSettings(settings);
  const entries = table.entries(maxItems).map(([key, value]) => [decodeSwiftValue(key, keyType, elementSettings), value]);
  const truncated = table.count > maxItems && `[truncated at ${maxItems}]`;
  if (valueType === undefined) {
    const elements = entries.map(([key]) => key);
    if (truncated) elements.push(truncated);
    return elements;
  }
  const result: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    addEntry(result, typeof key === "string" ? key : JSON.stringify(key), decodeSwiftValue(value, valueType, elementSettings));
  }
  if (truncated) addEntry(result, "...", truncated);
  return result;
}

// Returns undefined if the value isn't one of its type, which is then decoded by its kind.
export type SwiftTypeDecoder = (value: unknown, settings: DecoderSettings) => unknown;

const decodeDate: SwiftTypeDecoder = (value) => {
  const seconds = extractSingleNumberField(value, "_time");
  return seconds === undefined ? undefined : formatDateSeconds(seconds);
};

const decodeCGFloat: SwiftTypeDecoder = (value) => extractSingleNumberField(value, "native");

const decodeCharacter: SwiftTypeDecoder = (value, { maxLength }) => {
  const character = unwrapSwiftCharacter(value);
  return character === undefined ? undefined : truncateUtf8String(character, maxLength);
};

// A type whose fields don't show its value gets a decoder of its own here, under its name with the module.
const typeDecoders = new Map<string, SwiftTypeDecoder>([
  ["Foundation.Date", decodeDate],
  ["CoreGraphics.CGFloat", decodeCGFloat],
  ["CoreFoundation.CGFloat", decodeCGFloat],
  ["Foundation.CGFloat", decodeCGFloat],
  ["Swift.Character", decodeCharacter],
]);

export function registerSwiftTypeDecoder(typeName: string, decoder: SwiftTypeDecoder): void {
  typeDecoders.set(typeName, decoder);
}

function decodeKnownType(value: unknown, effectiveType: string, baseType: string, settings: DecoderSettings): unknown {
  const decoded = typeDecoders.get(effectiveType)?.(value, settings);
  if (decoded !== undefined || baseType === effectiveType) return decoded;
  return typeDecoders.get(baseType)?.(value, settings);
}

function decodeBridgeObject(object: SwiftObject, type: string, settings: DecoderSettings): unknown {
  if (object.$kind === "object") {
    return object.$handle.isNull() ? null : object.$handle.toString();
  }
  const plainValue = plainReaderOf(metadataOf(object.$type))?.(object.$handle);
  if (plainValue !== undefined) return decodeSwiftValue(plainValue, type, settings);
  const bridged = bridgedObject(object, (objcObject) => decodeObject(objcObject, settings).value);
  if (bridged !== undefined && bridged !== null) return bridged;
  try {
    const fields = object.$fields;
    if (fields === null || fields === undefined) return object.$handle.toString();
    return decodeSwiftValue(fields, type, settings);
  } catch {
    return object.$handle.toString();
  }
}

function decodePointer(pointer: NativePointer, baseType: string, settings: DecoderSettings): unknown {
  const cKind = importedCKindOf(baseType);
  if (cKind === "object" || isObjcClassName(baseType)) {
    if (pointer.isNull()) return null;
    const decoded = decodeObject(pointer, settings);
    return cKind === "object" ? decoded.value : decoded;
  }
  return pointer.toString();
}

function decodeTupleOrList(items: unknown[], baseType: string, settings: DecoderSettings): unknown {
  const marker = expansionLimit(settings);
  if (marker !== null) return marker;
  const nextSettings = childSettings(settings);
  const tupleElements = tupleElementsOf(baseType);
  if (tupleElements && tupleElements.length === items.length) {
    if (tupleElements.length > 0 && tupleElements.every((e) => e.label !== undefined)) {
      const named: Record<string, unknown> = {};
      for (let i = 0; i < tupleElements.length; i++) {
        addEntry(named, tupleElements[i].label!, decodeSwiftValue(items[i], tupleElements[i].type, nextSettings));
      }
      return named;
    }
    return items.map((item, i) => decodeSwiftValue(item, tupleElements[i].type, nextSettings));
  }
  const limit = Math.min(items.length, settings.maxItems);
  const out: unknown[] = [];
  for (let i = 0; i < limit; i++) out.push(decodeSwiftValue(items[i], "", nextSettings));
  if (items.length > settings.maxItems) out.push(`[truncated at ${settings.maxItems}]`);
  return out;
}

function decodeFields(fields: Record<string, unknown>, baseType: string, effectiveType: string, settings: DecoderSettings): unknown {
  if (isFunctionType(baseType) && fields.function instanceof NativePointer) {
    return fields.function.toString();
  }
  const bridged = bridgedSnapshotFields(effectiveType, fields, (object) => decodeObject(object, settings).value);
  if (bridged !== undefined && bridged !== null) return bridged;
  const marker = expansionLimit(settings);
  if (marker !== null) return marker;
  const nextSettings = childSettings(settings);
  const memberTypes = memberTypesOf(effectiveType);
  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(fields)) {
    addEntry(result, key, decodeSwiftValue(val, memberTypes?.get(key) ?? "", nextSettings));
  }
  return result;
}

export function decodeSwiftValue(raw: unknown, declaredType: string, settings: DecoderSettings): unknown {
  // Most values are plain ones, which need no look at their type. `Foundation.Date` arrives as a number.
  if (typeof raw === "boolean" || (typeof raw === "number" && !declaredType.includes("Foundation.Date"))) return raw;
  if (raw instanceof Int64 || raw instanceof UInt64) return raw.toString();
  if (raw === null) return null;
  if (typeof raw === "string" && declaredType === "Swift.String") return truncateUtf8String(raw, settings.maxLength);
  if (raw instanceof SwiftData) return decodeData(raw, settings.maxLength, settings.byteFormat);
  if (raw instanceof SwiftArray) return decodeArray(raw, settings);
  if (raw instanceof SwiftHashTable) return decodeHashTable(raw, settings);

  const unwrapped = unwrapInterceptorValue(raw, declaredType);
  if (unwrapped === null || unwrapped === undefined) return null;

  const baseType = baseTypeOf(declaredType);
  const effectiveType = isSwiftBridgeObject(unwrapped) ? unwrapped.$type.name : baseType;

  const known = decodeKnownType(unwrapped, effectiveType, baseType, settings);
  if (known !== undefined) return known;

  if (isSwiftBridgeObject(unwrapped)) return decodeBridgeObject(unwrapped, effectiveType, settings);
  if (unwrapped instanceof NativePointer) return decodePointer(unwrapped, baseType, settings);
  if (unwrapped instanceof Int64 || unwrapped instanceof UInt64 || typeof unwrapped === "bigint") return unwrapped.toString();
  if (typeof unwrapped === "string") return truncateUtf8String(unwrapped, settings.maxLength);
  if (typeof unwrapped === "boolean" || typeof unwrapped === "number") return unwrapped;
  if (Array.isArray(unwrapped)) return decodeTupleOrList(unwrapped, baseType, settings);
  if (typeof unwrapped === "object") return decodeFields(unwrapped as Record<string, unknown>, baseType, effectiveType, settings);
  return String(unwrapped);
}

export class SwiftValueDecoder extends Decoder<SwiftHookValue> {
  readonly decoderName = "SwiftValueDecoder";
  override readonly description =
    "Decodes a Swift value: standard library primitives and 64-bit decimal strings, structs as field objects, tuples as arrays (or objects when all elements are labeled), enums by case name and payload, Optionals as null or unwrapped value, Arrays/Sets/Dictionaries up to `maxItems`, `Data` according to `byteFormat`, `Date` as ISO 8601, other Foundation types via Objective-C bridging (e.g. `URL` as absolute string), Objective-C objects by class, and Swift class instances as their address.";

  decode(value: SwiftHookValue): DecodedValue {
    return { type: this.type, name: this.name, value: decodeSwiftValue(value, this.type, this.settings) };
  }
}
