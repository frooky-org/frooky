import { formatBytes } from "../bytes";
import type { BaseDecoderSettings } from "../frookySettings";
import { logTypeName } from "../logTypeName";
import { exactInteger } from "../utils";
import type { BaseDecoderResolver } from "./baseDecoderResolver";
import { ObjectId, TypedValue } from "./decodedValue";
import type { DecoderArgValues } from "./decoderArgs";
import type { Decode, DecoderFactory, InheritedLimits, Member, OwnSettings, TypeEntry } from "./decoderTypes";
import { Placeholder } from "./decoderTypes";
import { innerLimits } from "./elementsDecoder";
import { expansionLimit, MAX_DEPTH_MARKER } from "./expansionLimit";
import { describeMissing } from "./membersDecoder";

export type Settings = Readonly<BaseDecoderSettings>;

// A decoder with code: a file or an object with this function. It needs the settings only for a text or a list that it builds. See docs/develop.md, "Writing a Decoder".
export interface CodeDecoder extends Pick<DecoderFactory, "calls"> {
  decode: (value: any, settings: Settings) => unknown;
}

// A value of the app, in any language. Numbers, booleans and null are JavaScript values instead.
export class Value {
  constructor(
    private readonly object: any,
    private readonly known: KnownType,
    private readonly run: Run,
    private readonly slice?: DecoderArgValues,
    // Undefined for the value that the decoder is for.
    private readonly place?: Place,
    private readonly raw?: unknown,
  ) {}

  field(name: string): any {
    return this.read(this.known.member("field", name));
  }

  call(name: string): any {
    return this.read(this.known.member("method", name));
  }

  // Cut at `maxLength`, with `...`.
  text(): string {
    if (this.readable().entry.text) return this.readText(this.known.settings.maxLength);
    const data = this.bytes();
    return formatBytes(data, "string", data instanceof CutBytes);
  }

  // For what needs the whole text. Fails for more than `maxBytesRead`.
  allText(): string {
    if (!this.readable().entry.text) return formatBytes(this.allBytes(), "string", false);
    const limit = this.known.settings.maxBytesRead;
    const text = this.readText(limit);
    if (text.length > limit) throw new Error(`it has more than ${limit} characters, the limit of 'maxBytesRead'`);
    return text;
  }

  // Cut at `maxLength`. The event shows it with `...`.
  bytes(): Uint8Array {
    const [data, hasMore] = this.readBytes(this.readable().settings.maxLength);
    return hasMore ? new CutBytes(data) : data;
  }

  // For what needs all of them, e.g. a hash. Fails for more than `maxBytesRead`.
  allBytes(): Uint8Array {
    const { maxBytesRead } = this.readable().settings;
    const [data, hasMore] = this.readBytes(maxBytesRead);
    if (hasMore) throw new Error(`it has more than ${maxBytesRead} bytes, the limit of 'maxBytesRead'`);
    return data;
  }

  // What `show` returns for each element, at most `maxItems`. Shows each one at once, as its reference is freed before decode()
  // returns.
  items(show: (element: any) => unknown): unknown[] {
    const known = this.readable();
    const { object, slice, run } = this;
    const { list } = known.entry;
    const { maxItems } = known.settings;
    if (!list) throw new Error(`${known.describe()} has no elements`);
    const marker = expansionLimit({ maxItems, maxDepth: known.decoding.limitsAt(run.depth + 1).maxDepth });
    if (marker !== null) return [marker];
    const shown: unknown[] = [];
    const visit = (element: unknown, type?: string) =>
      runOnce(run.depth + 2, (ofElement) => {
        const value = known.decoding.placeOf(type).read(element, ofElement);
        shown.push(value === null ? null : known.decoding.show(show(value), ofElement.depth));
      });
    if (list(object, maxItems, visit, slice)) shown.push(`[truncated at ${maxItems}]`);
    return shown;
  }

  // The JNI reference of a Java object, the address of an Objective-C object or a pointer of C, for other functions of frooky.
  get handle(): NativePointer {
    this.readable();
    return this.object;
  }

  // The value of a reference or a number that such a function returns.
  wrap(type: string, raw: unknown): any {
    return this.readable().decoding.placeOf(type).read(raw, this.run);
  }

  toString(): string {
    return this.text();
  }

  showAt(depth: number): unknown {
    this.readable();
    if (this.place) return this.place.decoderAt(depth)(this.raw, this.slice);
    if (depth === 0) return undefined;
    throw new Error("the value itself can't be a part of what decode() returns, only its text(), its bytes() or its fields");
  }

  private readText(limit: number): string {
    const { known, object, slice } = this;
    const text = known.entry.text!(object, limit, slice);
    if (typeof text !== "string") throw new Error(`this ${known.describe()} has no text`);
    return text;
  }

  private readBytes(limit: number): [data: Uint8Array, hasMore: boolean] {
    const { known, object, slice } = this;
    if (!known.entry.bytes) throw new Error(`${known.describe()} has no text and no bytes`);
    return known.entry.bytes(object, limit, slice);
  }

  private read({ member, place, isItself }: KnownMember): any {
    this.readable();
    const { object, run } = this;
    if (member.isAvailable?.(object) === false) return undefined;
    const raw = member.read(object);
    return isItself?.(object, raw) ? null : place.read(raw, run, member.slice?.(object));
  }

  // To read a freed reference ends the app.
  private readable(): KnownType {
    if (this.run.isOver) throw new Error("a value can only be read while decode() runs, and an element only in the function for it");
    return this.known;
  }
}

// Bytes that are followed by more, which the event says.
class CutBytes extends Uint8Array {}

// Of decode() or of the function for an element. What it returns is in `depth` objects and lists.
type Run = { isOver: boolean; depth: number };

function runOnce<R>(depth: number, use: (run: Run) => R): R {
  const run = { isOver: false, depth };
  try {
    return use(run);
  } finally {
    run.isOver = true;
  }
}

type KnownMember = { member: Member<any>; place: Place; isItself?: (object: any, value: any) => boolean };

// What a decoder uses of a type, looked up with its first value.
class KnownType {
  readonly entry: TypeEntry<any>;
  readonly settings: InheritedLimits;
  readonly number?: (value: any) => unknown;
  private readonly members = { field: new Map<string, KnownMember>(), method: new Map<string, KnownMember>() };

  constructor(
    private readonly name: string,
    declared: string | undefined,
    private readonly resolver: BaseDecoderResolver<any>,
    readonly decoding: Decoding,
  ) {
    this.settings = decoding.settings;
    this.entry = resolver.entryOf(name, this.settings, declared);
    if (this.entry.decoder === "number") this.number = this.entry.number;
  }

  describe(): string {
    return logTypeName(this.resolver.shownType(this.name));
  }

  member(kind: "field" | "method", name: string): KnownMember {
    const members = this.members[kind];
    let known = members.get(name);
    if (!known) members.set(name, (known = this.find(kind, name)));
    return known;
  }

  private find(kind: "field" | "method", name: string): KnownMember {
    const { resolver, decoding } = this;
    const members = kind === "field" ? resolver.fields(this.name) : resolver.methods(this.name);
    const member = members.find((other) => other.name === name) ?? (kind === "method" ? resolver.methodNamed(this.name, name) : undefined);
    if (!member) throw new Error(`${this.describe()} has ${describeMissing(kind, name, members)}`);
    const place = new Place(member.type, member.resolver ?? resolver, decoding, member.settings);
    return { member, place, isItself: resolver.isItself(this.name, member.type) };
  }
}

// A field, a method or the elements of a list, whose values all have the same declared type.
class Place {
  private readonly runtimeType: ((value: any) => string) | undefined;
  private readonly canBeNull: boolean;
  // Of a declared type that says what the value is.
  private readonly known?: KnownType;
  private readonly types = new Map<string, KnownType>();
  private readonly decoders: Decode<any>[] = [];

  constructor(
    private readonly type: string | undefined,
    private readonly resolver: BaseDecoderResolver<any>,
    private readonly decoding: Decoding,
    private readonly settings: OwnSettings = {},
  ) {
    this.runtimeType = resolver.runtimeType(type);
    this.canBeNull = this.runtimeType !== undefined || resolver.canBeNull(type!);
    if (!this.runtimeType) this.known = new KnownType(type!, type, resolver, decoding);
  }

  read(raw: any, run: Run, slice?: DecoderArgValues): unknown {
    if (raw instanceof Placeholder) return raw.text;
    if (this.canBeNull && this.resolver.isNull(raw)) return null;
    const known = this.known ?? this.knownTypeOf(raw);
    if (known.number) return known.number(raw);
    return new Value(this.known ? raw : this.resolver.opened(raw), known, run, slice, this, raw);
  }

  private knownTypeOf(raw: any): KnownType {
    const name = this.runtimeType!(raw);
    let known = this.types.get(name);
    if (!known) this.types.set(name, (known = new KnownType(name, this.type, this.resolver, this.decoding)));
    return known;
  }

  decoderAt(depth: number): Decode<any> {
    return (this.decoders[depth] ??= this.resolver.decoderOf(this.type, this.settings, this.decoding.limitsAt(depth)));
  }
}

// A decoder for one type: all of its calls share what is looked up.
class Decoding {
  private readonly limits: InheritedLimits[];
  private readonly places = new Map<string | undefined, Place>();

  constructor(
    private readonly resolver: BaseDecoderResolver<any>,
    readonly settings: InheritedLimits,
  ) {
    this.limits = [{ ...innerLimits(settings), maxDepth: settings.maxDepth }];
  }

  limitsAt(depth: number): InheritedLimits {
    return (this.limits[depth] ??= innerLimits(this.limitsAt(depth - 1)));
  }

  placeOf(type: string | undefined): Place {
    let place = this.places.get(type);
    if (!place) this.places.set(type, (place = new Place(type, this.resolver, this)));
    return place;
  }

  // The other limits apply to what the decoder reads. Only here it is known how deep a value is in what it returns.
  show(result: unknown, depth: number): unknown {
    if (typeof result !== "object" || result === null) {
      if (typeof result === "function") throw new Error("decode() returned a function");
      return typeof result === "bigint" ? exactInteger(result) : result;
    }
    if (result instanceof Value) return result.showAt(depth);
    if (Object.getPrototypeOf(result) !== Object.prototype && !Array.isArray(result)) return this.showSpecial(result);
    const limits = this.limitsAt(depth);
    const marker = depth === 0 ? expansionLimit(limits) : limits.maxDepth <= 0 ? MAX_DEPTH_MARKER : null;
    if (marker !== null) return marker;
    if (Array.isArray(result)) return result.map((element) => this.show(element, depth + 1));
    let shown = result as Record<string, unknown>;
    for (const key of Object.keys(result)) {
      const value = this.show(shown[key], depth + 1);
      if (value === shown[key]) continue;
      // Not in the object of the decoder, which can be a constant.
      if (shown === result) shown = { ...shown };
      shown[key] = value;
    }
    return shown;
  }

  private showSpecial(result: object): unknown {
    if (result instanceof Uint8Array) return formatBytes(result, this.settings.byteFormat, result instanceof CutBytes);
    if (result instanceof Int64 || result instanceof UInt64) return exactInteger(result);
    if (result instanceof NativePointer) return result.toString();
    if (result instanceof TypedValue || result instanceof ObjectId) return result;
    throw new Error(`decode() returned a ${result.constructor?.name}`);
  }
}

export function isCodeDecoder(options: unknown): options is CodeDecoder {
  return typeof options === "object" && options !== null && typeof (options as CodeDecoder).decode === "function";
}

export function codeDecoder({ decode }: CodeDecoder): DecoderFactory {
  return ({ type, resolver, settings }) => {
    const decoding = new Decoding(resolver, settings);
    const known = new KnownType(type, type, resolver, decoding);
    return (object, slice) =>
      resolver.freeingReferences(() =>
        runOnce(0, (run) => {
          const value = known.number ? known.number(object) : new Value(object, known, run, slice);
          const shown = decoding.show(decode(value, settings), run.depth);
          return shown instanceof TypedValue ? shown.value : shown;
        }),
      );
  };
}
