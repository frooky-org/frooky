import { DEFAULT_BASE_DECODER_SETTINGS } from "../defaultValues";
import { addEntry } from "../utils";
import { BaseDecoder } from "./baseDecoder";
import { countText } from "./framework/decodedText";
import { TypedValue } from "./framework/decodedValue";
import type { Decode, DecodeSettings, DecoderContext, OwnSettings, ValueSettings } from "./framework/decoderTypes";
import { Placeholder } from "./framework/decoderTypes";
import { expansionLimit, MAX_DEPTH_MARKER } from "./framework/expansionLimit";
import { InnerValues, innerLimits } from "./framework/innerValue";

const truncated = (maxItems: number): string => `[truncated at ${maxItems}]`;

export class ListDecoder extends BaseDecoder {
  override readonly returnsEventValue = true;
  private readonly elements: InnerValues;
  private readonly areNumbers: boolean;

  constructor(context: DecoderContext<any>, elementSettings: OwnSettings = {}) {
    super(context);
    this.elements = new InnerValues(context, elementSettings);
    const { converter, resolver } = context;
    const { elementType } = converter;
    this.areNumbers =
      converter.can("numbers") && !resolver.sourcesOf(elementType!, elementType, elementSettings).some((source) => source.settings.decoder);
  }

  override fits(): boolean {
    return this.converter.can("list");
  }

  decode(list: unknown, settings: DecodeSettings): unknown {
    const marker = expansionLimit(settings);
    if (marker !== null) return marker;
    const [elements, hasMore] = this.areNumbers ? this.converter.toNumbers(list, settings) : this.oneByOne(list, settings);
    if (hasMore) elements.push(truncated(settings.maxItems));
    return elements;
  }

  private oneByOne(list: unknown, settings: DecodeSettings): [elements: unknown[], hasMore: boolean] {
    const elements: unknown[] = [];
    const hasMore = this.converter.toList(list, settings, (element, type) => elements.push(this.elements.decode(element, type)));
    return [elements, hasMore];
  }
}

export class MapDecoder extends BaseDecoder {
  override readonly returnsEventValue = true;
  private readonly elements: InnerValues;
  private readonly keys: InnerValues;
  private readonly keySettings: DecodeSettings;

  constructor(context: DecoderContext<any>, elementSettings?: OwnSettings) {
    super(context);
    this.elements = new InnerValues(context, elementSettings);
    this.keySettings = { ...DEFAULT_BASE_DECODER_SETTINGS, maxDepth: context.settings.maxDepth, objectLevelsLeft: 0 };
    this.keys = new InnerValues({ ...context, settings: this.keySettings, resolver: context.resolver.withoutHookFile() });
  }

  override fits(): boolean {
    return this.converter.can("map");
  }

  decode(map: unknown, settings: DecodeSettings): unknown {
    const marker = expansionLimit(settings);
    if (marker !== null) return marker;
    const entries: Record<string, unknown> = {};
    const hasMore = this.converter.toMap(map, settings, (key, element, type, keyType) =>
      addEntry(entries, this.textOfKey(key, keyType), this.elements.decode(element, type)),
    );
    if (hasMore === undefined) return undefined;
    if (hasMore) addEntry(entries, "...", truncated(settings.maxItems));
    return entries;
  }

  // A key is decoded like any other value if this gives a text, otherwise it is its class and id.
  private textOfKey(key: unknown, declared: string | undefined): string {
    if (typeof key === "string") return countText(key);
    const decoded = this.keys.decode(key, declared);
    const { value, objectId } = decoded instanceof TypedValue ? decoded : { value: decoded, objectId: undefined };
    if (objectId === undefined && value !== MAX_DEPTH_MARKER && (typeof value !== "object" || value === null)) return String(value);
    const { resolver } = this.context;
    const type = resolver.runtimeType(declared)?.(key) ?? declared!;
    const converter = resolver.converterOf(type, {});
    return converter.can("reference") ? String(converter.toReference(key)) : JSON.stringify(value);
  }
}

const limitsOfPointers = new WeakMap<ValueSettings, ValueSettings>();

// What the hook file says about a pointer is meant for what it points to. Always the same object, as `countedDepths` compares it.
function limitsOfPointer(own: ValueSettings): ValueSettings {
  let known = limitsOfPointers.get(own);
  if (!known) {
    const { decoder, slice, objectId, ...limits } = own;
    limitsOfPointers.set(own, (known = limits));
  }
  return known;
}

// What a pointer points to.
export class PointeeDecoder extends BaseDecoder {
  override readonly returnsEventValue = true;
  private readonly elementSettings: OwnSettings;
  private readonly canBeNull: boolean;
  // Created with the first pointer that isn't NULL, as a struct can point to one of its own type.
  private decodePointee?: Decode<any>;

  constructor(context: DecoderContext<any>, elementSettings: OwnSettings = {}) {
    super(context);
    const limits = context.own && limitsOfPointer(context.own);
    const { hookFile } = elementSettings;
    this.elementSettings = { ...elementSettings, hookFile: hookFile ? { ...limits, ...hookFile } : limits };
    const { elementType } = context.converter;
    this.canBeNull = elementType === undefined || context.resolver.canBeNull(elementType);
  }

  override fits(): boolean {
    return this.converter.can("pointee");
  }

  decode(pointer: unknown, settings: DecodeSettings): unknown {
    const { resolver, settings: own } = this.context;
    const value = this.converter.toPointee(pointer, settings);
    if (value instanceof Placeholder) return value.text;
    if (this.canBeNull && resolver.isNull(value)) return null;
    this.decodePointee ??= resolver.decoderOf(this.converter.elementType, this.elementSettings, innerLimits(own, 0));
    return this.decodePointee(value);
  }
}

// A value by what is in it. A map can be a list too, e.g. a Map of Java that is also an Iterable.
export class ElementsDecoder extends BaseDecoder {
  static override readonly decoderName = "elements";
  override readonly returnsEventValue = true;
  private readonly decoder: BaseDecoder | undefined;

  constructor(context: DecoderContext<any>, elementSettings?: OwnSettings) {
    super(context);
    const { converter } = context;
    const Decoder = converter.can("map") ? MapDecoder : converter.can("list") ? ListDecoder : converter.can("pointee") ? PointeeDecoder : undefined;
    this.decoder = Decoder && new Decoder(context, elementSettings);
  }

  override fits(): boolean {
    return this.decoder !== undefined;
  }

  decode(value: unknown, settings: DecodeSettings): unknown {
    return this.decoder!.decode(value, settings);
  }
}
