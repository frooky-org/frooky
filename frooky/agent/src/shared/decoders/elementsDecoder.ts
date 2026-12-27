import { countText } from "./decodedText";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../defaultValues";
import { addEntry } from "../utils";
import { TypedValue } from "./decodedValue";
import type { Decode, DecoderContext, InheritedLimits, OwnSettings, TypeEntry } from "./decoderTypes";
import { Placeholder } from "./decoderTypes";
import { expansionLimit, MAX_DEPTH_MARKER } from "./expansionLimit";

export function innerLimits({ maxDepth, maxItems, maxLength, maxBytesRead, byteFormat, objectLevelsLeft }: InheritedLimits): InheritedLimits {
  return { maxDepth: maxDepth - 1, maxItems, maxLength, maxBytesRead, byteFormat, objectId: false, objectLevelsLeft };
}

export function elementDecoder(
  { resolver, settings }: DecoderContext<any>,
  elementSettings: OwnSettings = {},
): (element: any, type?: string) => unknown {
  const decoders = new Map<string | undefined, Decode<any>>();
  return (element, type) => {
    if (element instanceof Placeholder) return element.text;
    let decode = decoders.get(type);
    if (!decode) decoders.set(type, (decode = resolver.decoderOf(type, elementSettings, innerLimits(settings))));
    return decode(element);
  };
}

export function listDecoder(
  context: DecoderContext<any>,
  elementSettings: OwnSettings = {},
  list: TypeEntry<any>["list"] = context.entry.list,
): Decode<any> | undefined {
  if (!list) return undefined;
  const { settings, resolver, entry } = context;
  const decodeElement = elementDecoder(context, elementSettings);
  const oneByOne: NonNullable<TypeEntry<any>["numbers"]> = (value, limit, slice) => {
    const elements: unknown[] = [];
    const hasMore = list(value, limit, (element, type) => elements.push(decodeElement(element, type)), slice);
    return [elements, hasMore];
  };
  const { elementType, numbers } = entry;
  const hasDecoder = numbers && resolver.sourcesOf(elementType!, elementType, elementSettings).some((source) => source.settings.decoder);
  const read = numbers && !hasDecoder ? numbers : oneByOne;
  return (value, slice) => {
    const marker = expansionLimit(settings);
    if (marker !== null) return marker;
    const [elements, hasMore] = read(value, settings.maxItems, slice);
    if (hasMore) elements.push(`[truncated at ${settings.maxItems}]`);
    return elements;
  };
}

export function mapDecoder(
  context: DecoderContext<any>,
  elementSettings?: OwnSettings,
  map: TypeEntry<any>["map"] = context.entry.map,
): Decode<any> | undefined {
  if (!map) return undefined;
  const { settings, resolver } = context;
  const decodeElement = elementDecoder(context, elementSettings);
  const keySettings = { ...DEFAULT_BASE_DECODER_SETTINGS, maxDepth: settings.maxDepth, objectLevelsLeft: 0 };
  const decodeKey = elementDecoder({ ...context, settings: keySettings, resolver: resolver.withoutHookFile() });
  // A key is shown like any other value if this is a text, otherwise by its class and id.
  const textOf = (key: unknown, declared: string | undefined): string => {
    if (typeof key === "string") return countText(key);
    const decoded = decodeKey(key, declared);
    const { value, objectId } = decoded instanceof TypedValue ? decoded : { value: decoded, objectId: undefined };
    if (objectId === undefined && value !== MAX_DEPTH_MARKER && (typeof value !== "object" || value === null)) return String(value);
    const type = resolver.runtimeType(declared)?.(key as any) ?? declared!;
    const { reference } = resolver.entryOf(type, keySettings);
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

function pointeeDecoder(context: DecoderContext<any>, elementSettings: OwnSettings = {}): Decode<any> | undefined {
  const { pointee, elementType } = context.entry;
  if (!pointee) return undefined;
  const { resolver, settings } = context;
  const canBeNull = elementType === undefined || resolver.canBeNull(elementType);
  // Created with the first pointer that isn't NULL, as a struct can point to one of its own type.
  let decode: Decode<any> | undefined;
  return (pointer, slice) => {
    const value = pointee(pointer, slice);
    if (value instanceof Placeholder) return value.text;
    if (canBeNull && resolver.isNull(value)) return null;
    decode ??= resolver.decoderOf(elementType, elementSettings, { ...innerLimits(settings), maxDepth: settings.maxDepth });
    return decode(value);
  };
}

export function elementsDecoder(context: DecoderContext<any>, elementSettings?: OwnSettings): Decode<any> | undefined {
  // A map can be a list too, e.g. a Map of Java that is also an Iterable.
  return mapDecoder(context, elementSettings) ?? listDecoder(context, elementSettings) ?? pointeeDecoder(context, elementSettings);
}
