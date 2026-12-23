import { DEFAULT_BASE_DECODER_SETTINGS } from "../defaultValues";
import { addEntry } from "../utils";
import { TypedValue } from "./decodedValue";
import type { Decode, DecoderContext, InheritedLimits, OwnSettings } from "./decoderTypes";
import { expansionLimit, MAX_DEPTH_MARKER } from "./recursiveDecoder";
import type { Content } from "./valueReader";
import { Placeholder } from "./valueReader";

export function innerLimits({ maxDepth, maxItems, maxLength, byteFormat, objectLevelsLeft }: InheritedLimits): InheritedLimits {
  return { maxDepth: maxDepth - 1, maxItems, maxLength, byteFormat, objectLevelsLeft };
}

export function elementDecoder(
  { lookup, settings }: DecoderContext<any>,
  elementSettings: OwnSettings = {},
): (element: any, type?: string) => unknown {
  const decoders = new Map<string | undefined, Decode<any>>();
  return (element, type) => {
    if (element instanceof Placeholder) return element.text;
    let decode = decoders.get(type);
    if (!decode) decoders.set(type, (decode = lookup.decoderOf(type, elementSettings, innerLimits(settings))));
    return decode(element);
  };
}

export function listDecoder(
  context: DecoderContext<any>,
  elementSettings?: OwnSettings,
  list: Content<any>["list"] = context.content.list,
): Decode<any> | undefined {
  if (!list) return undefined;
  const { settings } = context;
  const decodeElement = elementDecoder(context, elementSettings);
  return (value, slice) => {
    const marker = expansionLimit(settings);
    if (marker !== null) return marker;
    const elements: unknown[] = [];
    const hasMore = list(value, settings.maxItems, (element, type) => elements.push(decodeElement(element, type)), slice);
    if (hasMore) elements.push(`[truncated at ${settings.maxItems}]`);
    return elements;
  };
}

export function mapDecoder(
  context: DecoderContext<any>,
  elementSettings?: OwnSettings,
  map: Content<any>["map"] = context.content.map,
): Decode<any> | undefined {
  if (!map) return undefined;
  const { settings, lookup } = context;
  const decodeElement = elementDecoder(context, elementSettings);
  const keySettings = { ...DEFAULT_BASE_DECODER_SETTINGS, maxDepth: settings.maxDepth, objectLevelsLeft: 0 };
  const decodeKey = elementDecoder({ ...context, settings: keySettings, lookup: lookup.withoutHookFile() });
  // A key is shown like any other value if this is a text, otherwise by its class and hash code.
  const textOf = (key: unknown, declared: string | undefined): string => {
    if (typeof key === "string") return key;
    const decoded = decodeKey(key, declared);
    const { value, hashCode } = decoded instanceof TypedValue ? decoded : { value: decoded, hashCode: undefined };
    if (hashCode === undefined && value !== MAX_DEPTH_MARKER && (typeof value !== "object" || value === null)) return String(value);
    const type = lookup.reader.runtimeType?.(declared)?.(key as any) ?? declared!;
    const { reference } = lookup.reader.content(type, keySettings);
    return reference ? String(reference(key)) : JSON.stringify(value);
  };
  return (value) => {
    const marker = expansionLimit(settings);
    if (marker !== null) return marker;
    const entries: Record<string, unknown> = {};
    const hasMore = map(value, settings.maxItems, (key, element, type, keyType) =>
      addEntry(entries, textOf(key, keyType), decodeElement(element, type)),
    );
    if (hasMore === undefined) return undefined;
    if (hasMore) addEntry(entries, "...", `[truncated at ${settings.maxItems}]`);
    return entries;
  };
}

export function pointeeDecoder(context: DecoderContext<any>, elementSettings: OwnSettings = {}): Decode<any> | undefined {
  const { pointee, elementType } = context.content;
  if (!pointee) return undefined;
  const { lookup, settings } = context;
  // Created with the first pointer that isn't NULL, as a struct can point to one of its own type.
  let decode: Decode<any> | undefined;
  return (pointer, slice) => {
    const value = pointee(pointer, slice);
    if (value instanceof Placeholder) return value.text;
    if (lookup.reader.isNull(value, elementType)) return null;
    decode ??= lookup.decoderOf(elementType, elementSettings, { ...innerLimits(settings), maxDepth: settings.maxDepth });
    return decode(value);
  };
}

export function elementsDecoder(context: DecoderContext<any>, elementSettings?: OwnSettings): Decode<any> | undefined {
  return listDecoder(context, elementSettings) ?? mapDecoder(context, elementSettings) ?? pointeeDecoder(context, elementSettings);
}
