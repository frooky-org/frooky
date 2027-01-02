import { exactInteger } from "../utils";
import type { SliceCounts } from "./framework/decoderArgs";
import { CallSlice } from "./framework/decoderArgs";
import type { DecoderContext, DecodeSettings, Member } from "./framework/decoderTypes";
import { MAX_DEPTH_MARKER } from "./framework/expansionLimit";
import type { OpenValue, Scope } from "./framework/innerValue";
import { InnerValue, InnerValues } from "./framework/innerValue";
import { describeMissing } from "./framework/memberChoice";
import type { BaseValueConverter, Cut } from "./framework/valueConverter";

// Decodes a value for an event. See docs/develop.md, "Writing a Decoder". A decoder is created once for each type of a parameter,
// and decode() runs on every call, on any thread of the app: it keeps nothing about a call.
export abstract class BaseDecoder<TValue = any> {
  // The name in a hook file, only for a decoder that works on every value that it fits.
  static readonly decoderName?: string;
  // The types that the decoder is for, as the resolver compares them with the declared type or the class of an object.
  static readonly types?: readonly string[];
  // Objective-C and Swift: the methods that run while it decodes an object. It isn't used if the app has replaced one of them.
  static readonly calls?: readonly string[];
  // Whether one decoder is enough for the parameters of all hooks with this type. It then keeps nothing at all, and the value has no
  // others in it.
  static readonly isShared: boolean = false;

  // Whether decode() returns what an event can have as it is, so that frooky doesn't look for bytes, pointers and objects in it.
  readonly returnsEventValue: boolean = false;
  // Whether what decode() returns names the class of the object already, so that the event doesn't name it again.
  readonly returnsClassAndId: boolean = false;

  protected readonly type: string;
  protected readonly converter: BaseValueConverter<any>;
  private inner?: InnerValues;

  // Throws if the options or the settings of the hook file are wrong. The next decoder is used then.
  constructor(protected readonly context: DecoderContext<any>) {
    this.type = context.type;
    this.converter = context.converter;
  }

  // Whether the decoder can decode a value of this type. If not, it decodes the elements of a list.
  fits(): boolean {
    return true;
  }

  // Returns undefined to leave the value to the next decoder, and throws if it can't be decoded.
  abstract decode(value: TValue, settings: DecodeSettings): unknown;

  // What the resolver calls, with the value as the hook gets it.
  run(raw: unknown, settings: DecodeSettings): unknown {
    return this.returnsEventValue ? this.decode(raw as TValue, settings) : this.decodeWhole(raw as TValue, settings);
  }

  // Decodes also what decode() has returned, and ends a chain of values that decode each other.
  protected decodeWhole(value: TValue, settings: DecodeSettings): unknown {
    if (settings.maxDepth < 0) return MAX_DEPTH_MARKER;
    const result = this.decode(value, settings);
    // The value itself says nothing new, so the next decoder decodes it.
    if (result === value && typeof result === "object") return undefined;
    return this.returnsEventValue ? result : this.innerValues.toEventValue(result);
  }

  protected toText(value: unknown, settings: DecodeSettings): Cut<string> {
    const { converter, value: raw, slice } = this.open(value);
    const text = converter.toText(raw, withSlice(value, settings, slice));
    if (!text) throw new Error("it has no text");
    return text;
  }

  protected toBytes(value: unknown, settings: DecodeSettings): Cut<Uint8Array> {
    const { converter, value: raw, slice } = this.open(value);
    return converter.toBytes(raw, withSlice(value, settings, slice));
  }

  protected toNumber(value: unknown): number | string | boolean {
    if (typeof value === "number" || typeof value === "boolean") return value;
    if (value instanceof Int64 || value instanceof UInt64) return exactInteger(value);
    const { converter, value: raw } = this.open(value);
    return converter.toNumber(raw) as number | string | boolean;
  }

  // Numbers, booleans and null are values of TypeScript. Everything else is an InnerValue: return it to have it decoded like
  // everywhere else, or read it with toText(), toBytes() and so on. Returns whether there are more than `maxItems`.
  protected toList(value: unknown, settings: DecodeSettings, visit: (element: any) => void): boolean {
    const { converter, value: raw, slice, scope } = this.open(value);
    return converter.toList(raw, withSlice(value, settings, slice), (element, type) => this.visitInner(element, type, scope, visit));
  }

  protected toMap(value: unknown, settings: DecodeSettings, visit: (key: any, element: any) => void): boolean {
    const { converter, value: raw, scope } = this.open(value);
    const hasMore = converter.toMap(raw, settings, (key, element, type, keyType) =>
      this.visitInner(element, type, scope, (innerElement) =>
        // The names in a Bundle are strings of TypeScript.
        typeof key === "string" && keyType === undefined
          ? visit(key, innerElement)
          : this.visitInner(key, keyType, scope, (innerKey) => visit(innerKey, innerElement)),
      ),
    );
    if (hasMore === undefined) throw new Error("it has no entries");
    return hasMore;
  }

  // The fields of an object or a struct by their names, only these if there are some.
  protected toFields(value: unknown, ...names: string[]): Record<string, any> {
    return this.readMembers("field", this.open(value), names);
  }

  // What these methods without arguments return. They run code of the object, so only call what changes nothing.
  protected callMethods(value: unknown, ...names: string[]): Record<string, any> {
    return this.readMembers("method", this.open(value), names);
  }

  // As frooky decodes this value anywhere else.
  protected decodeInner(value: unknown): unknown {
    return value instanceof InnerValue ? value.decodeAt(1) : this.innerValues.toEventValue(value, 1);
  }

  // As a value of a declared type, e.g. `struct point *`, with its length if it is a buffer.
  protected decodeAs(type: string, value: unknown, slice?: SliceCounts): unknown {
    const raw = value instanceof InnerValue ? value.raw : value;
    const object = typeof raw === "object" && raw !== null ? this.context.resolver.objectOfBridge(raw) : undefined;
    return this.valuesAs(slice !== undefined).decode(object?.value ?? raw, type, slice);
  }

  // The value itself, and how to read it. Each language says it for the other values that a decoder can have.
  protected open(value: unknown): OpenValue {
    return value instanceof InnerValue ? value.open() : this.openOther(value);
  }

  protected openOther(value: unknown): OpenValue {
    return { converter: this.converter, value };
  }

  protected get innerValues(): InnerValues {
    return (this.inner ??= new InnerValues(this.context));
  }

  private slicedValues?: InnerValues;
  // Without a length, a pointer of C is a text or a single value.
  private valuesAs(isSliced: boolean): InnerValues {
    if (!isSliced) return this.innerValues;
    return (this.slicedValues ??= new InnerValues(this.context, { registry: { slice: { length: 0 } } }));
  }

  private visitInner(raw: any, type: string | undefined, outer: Scope | undefined, visit: (value: unknown) => void): void {
    const scope: Scope = { outer, isOver: false };
    try {
      visit(this.innerValues.placeOf(type).read(raw, undefined, scope));
    } finally {
      scope.isOver = true;
    }
  }

  // Looked up with the first value of a type, as it can take a while.
  private readonly knownMembers = new Map<string, ChosenMember[]>();

  private membersOf(kind: "field" | "method", converter: BaseValueConverter<any>, names: readonly string[]): ChosenMember[] {
    const key = `${kind} ${converter.type} ${names.join()}`;
    let chosen = this.knownMembers.get(key);
    if (!chosen) {
      const { resolver } = this.context;
      const all = kind === "field" ? converter.fields() : converter.methods();
      const memberNamed = (name: string) => {
        const member = all.find((other) => other.name === name) ?? (kind === "method" ? converter.methodNamed(name) : undefined);
        if (!member) throw new Error(`${resolver.describe(converter.type)} has ${describeMissing(kind, name, all)}`);
        return member;
      };
      chosen = (names.length === 0 ? all : names.map(memberNamed)).map((member) => ({
        member,
        isItself: resolver.isItself(converter.type, member.type),
      }));
      this.knownMembers.set(key, chosen);
    }
    return chosen;
  }

  protected readMembers(kind: "field" | "method", { converter, value: object, scope }: OpenValue, names: readonly string[]): Record<string, any> {
    const values: Record<string, unknown> = {};
    for (const { member, isItself } of this.membersOf(kind, converter, names)) {
      if (member.isAvailable?.(object) === false) continue;
      const raw = member.read(object);
      values[member.name] = isItself?.(object, raw) ? null : this.innerValues.placeOfMember(member).read(raw, member.slice?.(object), scope);
    }
    return values;
  }
}

type ChosenMember = { member: Member<any>; isItself?: (object: any, value: any) => boolean };

// The `slice` of the hook file is for the value itself, not for the ones in it.
function withSlice(value: unknown, settings: DecodeSettings, own: SliceCounts | undefined): DecodeSettings {
  if (!(value instanceof InnerValue)) return settings;
  return settings.slice === undefined || settings.slice instanceof CallSlice ? { ...settings, slice: own } : settings;
}
