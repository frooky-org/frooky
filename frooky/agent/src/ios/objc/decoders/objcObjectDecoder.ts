import { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { childSettings, expansionLimit } from "../../../shared/decoders/recursiveDecoder";
import type { DecoderSettings } from "../../../shared/frookySettings";
import { addEntry, addressHashCode } from "../../../shared/utils";
import { formatBytes } from "../../../shared/bytes";
import { objcMessages } from "../objcMessages";
import type { ClassInfo } from "./objcClassInfo";
import { classInfo, className } from "./objcClassInfo";
import { description, nsDataBytes, nsStringValue, numberValue } from "./objcObjectValues";

export type ObjcClassDecoder = (object: NativePointer, settings: DecoderSettings, info: ClassInfo) => unknown;

function decodeData(data: NativePointer, settings: DecoderSettings): string {
  const [bytes, truncated] = nsDataBytes(data, settings.maxLength);
  return formatBytes(bytes, settings.byteFormat, truncated);
}

function decodeUrl(url: NativePointer): string | null {
  const absoluteString = objcMessages.absoluteString(url);
  return absoluteString.isNull() ? null : nsStringValue(absoluteString);
}

function decodeArray(array: NativePointer, settings: DecoderSettings): unknown {
  const marker = expansionLimit(settings);
  if (marker !== null) return marker;
  const { maxItems } = settings;
  const count = Number(objcMessages.count(array));
  const elementSettings = childSettings(settings);
  const values: unknown[] = [];
  for (let i = 0; i < Math.min(count, maxItems); i++) values.push(decodeObjectOrNull(objcMessages.objectAtIndex(array, i), elementSettings));
  if (count > maxItems) values.push(`[truncated at ${maxItems}]`);
  return values;
}

function decodeSet(set: NativePointer, settings: DecoderSettings): unknown {
  const marker = expansionLimit(settings);
  if (marker !== null) return marker;
  const { maxItems } = settings;
  const count = Number(objcMessages.count(set));
  const enumerator = objcMessages.objectEnumerator(set);
  const elementSettings = childSettings(settings);
  const values: unknown[] = [];
  const limit = Math.min(count, maxItems);
  for (let i = 0; i < limit; i++) {
    const element = objcMessages.nextObject(enumerator);
    if (element.isNull()) break;
    values.push(decodeObject(element, elementSettings));
  }
  if (count > maxItems) values.push(`[truncated at ${maxItems}]`);
  return values;
}

function decodeDictionary(dictionary: NativePointer, settings: DecoderSettings): unknown {
  const marker = expansionLimit(settings);
  if (marker !== null) return marker;
  const { maxItems, maxLength } = settings;
  const count = Number(objcMessages.count(dictionary));
  const enumerator = objcMessages.keyEnumerator(dictionary);
  const entrySettings = childSettings(settings);
  // JSON object keys must be strings, so keys are formatted via -description.
  const entries: Record<string, unknown> = {};
  const limit = Math.min(count, maxItems);
  for (let i = 0; i < limit; i++) {
    const key = objcMessages.nextObject(enumerator);
    if (key.isNull()) break;
    addEntry(entries, description(key, maxLength), decodeObjectOrNull(objcMessages.objectForKey(dictionary, key), entrySettings));
  }
  if (count > maxItems) addEntry(entries, "...", `[truncated at ${maxItems}]`);
  return entries;
}

const decodeDescription: ObjcClassDecoder = (object, { maxLength }) => description(object, maxLength);

// A class with rules of its own gets its decoder here. It also decodes the subclasses of the class, which are shown under
// its name, and the decoder of the nearest superclass wins.
const classDecoders = new Map<string, ObjcClassDecoder>([
  ["NSString", (string, { maxLength }) => nsStringValue(string, maxLength)],
  ["NSData", decodeData],
  ["NSNumber", (number, _settings, info) => numberValue(number, info.className === "__NSCFBoolean")],
  // A subclass of NSNumber, but its decimal string keeps the digits a double can't hold.
  ["NSDecimalNumber", (decimal) => nsStringValue(objcMessages.stringValue(decimal))],
  ["NSArray", decodeArray],
  ["NSOrderedSet", decodeArray],
  ["NSSet", decodeSet],
  ["NSDictionary", decodeDictionary],
  ["NSURL", decodeUrl],
  ["NSNull", () => null],
]);

type ResolvedClass = { type: string; decode: ObjcClassDecoder };
const resolvedClasses = new Map<ClassInfo, ResolvedClass>();

export function registerObjcClassDecoder(className: string, decoder: ObjcClassDecoder): void {
  classDecoders.set(className, decoder);
  resolvedClasses.clear();
}

function resolveClass(info: ClassInfo): ResolvedClass {
  let resolved = resolvedClasses.get(info);
  if (resolved === undefined) {
    const decodedClass = info.ancestors.find((name) => classDecoders.has(name));
    resolved =
      decodedClass === undefined
        ? { type: info.publicName, decode: decodeDescription }
        : { type: decodedClass, decode: classDecoders.get(decodedClass)! };
    resolvedClasses.set(info, resolved);
  }
  return resolved;
}

export function decodeObject(object: NativePointer, settings: DecoderSettings): DecodedValue {
  const info = classInfo(object);
  if (info === undefined) return { type: "Class", value: className(object) };
  const { type, decode } = resolveClass(info);
  return { type, value: decode(object, settings, info) };
}

export function objectIdentity(object: NativePointer): Pick<DecodedValue, "value" | "hashCode"> {
  const info = classInfo(object);
  return { value: info === undefined ? className(object) : resolveClass(info).type, hashCode: addressHashCode(object) };
}

function decodeObjectOrNull(object: NativePointer, settings: DecoderSettings): DecodedValue {
  return object.isNull() ? { type: "null", value: null } : decodeObject(object, settings);
}

// Untyped id/instancetype values preserve their runtime class in the output, matching Java Object.
export class ObjcObjectDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcObjectDecoder";
  override readonly description =
    "Decodes an object by its class: NSString as a string, NSData according to `byteFormat`, NSNumber as a number, NSDecimalNumber as its decimal string, NSArray, NSSet and NSDictionary element by element, NSURL as its absolute string, anything else as its `-description`.";

  private readonly isUntyped = /^(id|instancetype)\b/.test(this.type.trim());

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    const decoded = decodeObject(value, this.settings);
    return { type: this.type, name: this.name, value: this.isUntyped ? decoded : decoded.value };
  }
}
