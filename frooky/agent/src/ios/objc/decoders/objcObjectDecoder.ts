import { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { childSettings, expansionLimit } from "../../../shared/decoders/recursiveDecoder";
import type { DecoderSettings } from "../../../shared/frookySettings";
import { addEntry } from "../../../shared/utils";
import { formatBytes } from "../../../shared/bytes";
import { objcMessages } from "../objcMessages";
import type { ClassInfo, ObjectFamily } from "./objcClassInfo";
import { classInfo, className } from "./objcClassInfo";
import { description, nsDataBytes, nsStringValue, numberValue } from "./objcObjectValues";

type ObjectValueDecoder = (object: NativePointer, settings: DecoderSettings, info: ClassInfo) => unknown;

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

// A class gets a decoder of its own with a family in FAMILY_BY_CLASS (objcClassInfo.ts) and its decoder here.
const VALUE_DECODERS: Record<ObjectFamily, ObjectValueDecoder> = {
  string: (string, { maxLength }) => nsStringValue(string, maxLength),
  data: decodeData,
  number: (number, _settings, info) => numberValue(number, info.className === "__NSCFBoolean"),
  decimal: (decimal) => nsStringValue(objcMessages.stringValue(decimal)),
  array: decodeArray,
  set: decodeSet,
  dictionary: decodeDictionary,
  url: decodeUrl,
  null: () => null,
  other: (object, { maxLength }) => description(object, maxLength),
};

export function decodeObject(object: NativePointer, settings: DecoderSettings): DecodedValue {
  const info = classInfo(object);
  if (info === undefined) return { type: "Class", value: className(object) };
  return { type: info.publicName, value: VALUE_DECODERS[info.family](object, settings, info) };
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
