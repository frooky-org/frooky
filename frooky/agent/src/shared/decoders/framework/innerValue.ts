import { formatBytes } from "../../bytes";
import { exactInteger } from "../../utils";
import type { BaseDecoderResolver } from "./baseDecoderResolver";
import { decoderName } from "./decoderChoice";
import { ObjectId, TypedValue } from "./decodedValue";
import type { DecoderArgValues, SliceCounts } from "./decoderArgs";
import { CallSlice } from "./decoderArgs";
import type { Decode, DecoderContext, InheritedLimits, Member, OwnSettings } from "./decoderTypes";
import { Placeholder } from "./decoderTypes";
import { expansionLimit, HIGHEST_LIMITS, MAX_DEPTH_MARKER } from "./expansionLimit";
import type { BaseValueConverter } from "./valueConverter";

// Of the values in a value. What a pointer points to is no level of its own.
export function innerLimits(
  { maxDepth, maxItems, maxLength, maxBytesRead, byteFormat, levelsLeft = HIGHEST_LIMITS.maxDepth, countedDepths }: InheritedLimits,
  levels = 1,
): InheritedLimits {
  const limits = { maxItems, maxLength, maxBytesRead, byteFormat, objectId: false, countedDepths };
  return { ...limits, maxDepth: maxDepth - levels, levelsLeft: levelsLeft - levels };
}

// The visit of an element, after which Java frees the references to it and to what was read from it.
export type Scope = { outer?: Scope; isOver: boolean };

export type OpenValue = { converter: BaseValueConverter<any>; value: any; slice?: SliceCounts; scope?: Scope };

// A value in another one, e.g. a field or an element of a list, still as Frida gives it, with what is known about its type.
export class InnerValue {
  constructor(
    private readonly place: Place,
    private readonly rawValue: unknown,
    private readonly slice?: DecoderArgValues,
    private readonly scope?: Scope,
  ) {}

  get raw(): unknown {
    this.checkFreed();
    return this.rawValue;
  }

  open(): OpenValue {
    return { ...this.place.open(this.raw), slice: this.slice && new CallSlice(this.slice), scope: this.scope };
  }

  decodeAt(depth: number): unknown {
    return this.place.decoderAt(depth)(this.raw, this.slice);
  }

  // To read a freed reference of Java ends the app.
  private checkFreed(): void {
    for (let scope = this.scope; scope; scope = scope.outer)
      if (scope.isOver) throw new Error("an element of a list or a map can only be read in the function that gets it");
  }
}

// A field, a method or the elements of a list, whose values all have the same declared type.
class Place {
  private readonly runtimeType: ((value: any) => string) | undefined;
  private readonly converters = new Map<string, BaseValueConverter<any>>();
  private readonly numberTypes = new Map<string, boolean>();
  private readonly decoders: Decode<any>[] = [];

  constructor(
    private readonly type: string | undefined,
    private readonly resolver: BaseDecoderResolver<any>,
    private readonly own: OwnSettings,
    private readonly inner: InnerValues,
  ) {
    this.runtimeType = resolver.runtimeType(type);
  }

  // Numbers, booleans and null are the same in TypeScript, and what can't be read is a text that says so.
  read(raw: any, slice?: DecoderArgValues, scope?: Scope): unknown {
    if (raw instanceof Placeholder) return raw.text;
    if ((this.runtimeType || this.resolver.canBeNull(this.type!)) && this.resolver.isNull(raw)) return null;
    const type = this.runtimeType?.(raw) ?? this.type!;
    let isNumber = this.numberTypes.get(type);
    if (isNumber === undefined) {
      isNumber = decoderName(this.resolver.defaultDecoder(type, this.inner.limitsAt(1), this.type)) === "primitive";
      this.numberTypes.set(type, isNumber);
    }
    if (!isNumber) return new InnerValue(this, raw, slice, scope);
    const { converter, value } = this.open(raw);
    return converter.toNumber(value);
  }

  open(raw: any): OpenValue {
    const type = this.runtimeType?.(raw) ?? this.type!;
    let converter = this.converters.get(type);
    if (!converter) this.converters.set(type, (converter = this.resolver.converterOf(type, { slice: this.ownSlice() }, this.type)));
    return { converter, value: this.runtimeType ? this.resolver.opened(raw) : raw };
  }

  decoderAt(depth: number): Decode<any> {
    return (this.decoders[depth] ??= this.resolver.decoderOf(this.type, this.own, this.inner.limitsAt(depth)));
  }

  private ownSlice() {
    return (this.own.hookFile ?? this.own.registry)?.slice;
  }
}

// The values in the values of one decoder. All of its calls share what is looked up.
export class InnerValues {
  private readonly limits: InheritedLimits[];
  private readonly places = new Map<string, Place>();
  private readonly elementDecoders = new Map<string | undefined, Decode<any>>();
  private readonly memberPlaces = new Map<Member<any>, Place>();

  constructor(
    private readonly context: DecoderContext<any>,
    // What is said about each element of a list or a map.
    private readonly elementSettings: OwnSettings = {},
  ) {
    const { settings } = context;
    this.limits = [innerLimits(settings, 0)];
  }

  // Of a value that is in `depth` objects and lists.
  limitsAt(depth: number): InheritedLimits {
    return (this.limits[depth] ??= innerLimits(this.limitsAt(depth - 1)));
  }

  placeOf(type: string | undefined): Place {
    const key = type ?? "";
    let place = this.places.get(key);
    if (!place) this.places.set(key, (place = new Place(type, this.context.resolver, this.elementSettings, this)));
    return place;
  }

  placeOfMember(member: Member<any>): Place {
    let place = this.memberPlaces.get(member);
    if (!place) {
      place = new Place(member.type, member.resolver ?? this.context.resolver, member.settings ?? {}, this);
      this.memberPlaces.set(member, place);
    }
    return place;
  }

  // Runs for each element of a list.
  decode(raw: any, type: string | undefined, slice?: DecoderArgValues): unknown {
    if (raw instanceof Placeholder) return raw.text;
    let decode = this.elementDecoders.get(type);
    if (!decode) this.elementDecoders.set(type, (decode = this.placeOf(type).decoderAt(1)));
    return decode(raw, slice);
  }

  // What a decoder returns can have bytes, pointers, objects of the app and inner values in it.
  toEventValue(result: unknown, depth = 0): unknown {
    if (typeof result !== "object" || result === null) {
      if (typeof result === "function") throw new Error("decode() returned a function");
      return typeof result === "bigint" ? exactInteger(result) : result;
    }
    // The type of the whole value is already in the event.
    const withoutOuterType = (decoded: unknown) => (depth === 0 && decoded instanceof TypedValue ? decoded.value : decoded);
    if (result instanceof InnerValue) return withoutOuterType(result.decodeAt(depth));
    if (Object.getPrototypeOf(result) !== Object.prototype) {
      const object = this.context.resolver.objectOfBridge(result);
      if (object) return withoutOuterType(this.placeOf(object.type).decoderAt(depth)(object.value));
      if (!Array.isArray(result)) return this.specialValue(result);
    }
    const limits = this.limitsAt(depth);
    const marker = depth === 0 ? expansionLimit(limits) : limits.maxDepth <= 0 ? MAX_DEPTH_MARKER : null;
    if (marker !== null) return marker;
    if (Array.isArray(result)) return result.map((element) => this.toEventValue(element, depth + 1));
    // Not in the object of the decoder, which can be a constant.
    return Object.fromEntries(Object.entries(result).map(([key, value]) => [key, this.toEventValue(value, depth + 1)]));
  }

  private specialValue(result: object): unknown {
    if (result instanceof Uint8Array) return formatBytes(result, this.context.settings.byteFormat, false);
    if (result instanceof Int64 || result instanceof UInt64) return exactInteger(result);
    if (result instanceof NativePointer) return result.isNull() ? null : result.toString();
    if (result instanceof TypedValue || result instanceof ObjectId) return result;
    throw new Error(`decode() returned a ${result.constructor?.name}`);
  }
}
