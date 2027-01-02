import { textOfBytes, utf8BytesOf } from "../../bytes";
import { logTypeName } from "../../logTypeName";
import type { DecodingLimits } from "../../frookySettings";
import type { SliceCounts } from "./decoderArgs";
import { MissingLengthError } from "./decoderArgs";
import type { Member, Placeholder } from "./decoderTypes";

type HasMore = boolean;

// What was read of a value up to a limit, and whether there is more.
export type Cut<T> = [data: T, hasMore: HasMore];

export type ReadSettings = Pick<DecodingLimits, "maxLength" | "maxItems"> & { slice?: SliceCounts };

export type VisitElement<T> = (element: T | Placeholder, type?: string) => void;
export type VisitEntry<T> = (key: T | string, element: T | Placeholder, type?: string, keyType?: string) => void;

// How the values of one type are read. A function that returns undefined has nothing for this value, e.g. the text of a Swift
// enum with a payload.
export interface ValueReaders<T> {
  // Of all elements or of the pointee, if only the declaration says it.
  elementType?: string;
  // How many bits an integer has, or undefined for another number. Only an object says it at runtime.
  bitCount?: number | ((value: T) => number | undefined);
  // The text is the value itself, e.g. of a String, and not only a description of it.
  isText?: true;
  // Only a `slice` says how much a pointer points to. `bytes` are then those of one element, if it has any.
  needsLength?: true;
  text?: (value: T, limit: number, slice?: SliceCounts) => Cut<string> | null | undefined;
  bytes?: (value: T, limit: number, slice?: SliceCounts) => Cut<Uint8Array>;
  number?: (value: T) => unknown;
  bits?: (value: T) => UInt64;
  list?: (value: T, limit: number, visit: VisitElement<T>, slice?: SliceCounts) => HasMore;
  // The elements of a list of numbers as `number` gives them, all at once.
  numbers?: (value: T, limit: number, slice?: SliceCounts) => Cut<unknown[]>;
  map?: (value: T, limit: number, visit: VisitEntry<T>) => HasMore | undefined;
  pointee?: (pointer: T, slice?: SliceCounts) => T | Placeholder;
  // A pointer by its address. Other values have none, e.g. a Swift struct.
  reference?: (value: T) => unknown;
  // An object by its class and id, unless it has a `reference`.
  classAndId?: (value: T) => string;
  // An `ObjectId`, or what is shown for a value without one.
  identity?: (value: T) => unknown;
}

// Converts the raw values of one type, as Frida gives them, into values of TypeScript. This is the strategy pattern: a decoder
// gets the converter of its language from the resolver, and doesn't know which one it is.
export abstract class BaseValueConverter<T> {
  // The readers that run for most values, as a lookup in every call takes longer than reading a number.
  private readonly text: ValueReaders<T>["text"];
  private readonly number: ValueReaders<T>["number"];
  private readonly bytes: ValueReaders<T>["bytes"];

  constructor(
    readonly type: string,
    protected readonly readers: ValueReaders<T>,
  ) {
    this.text = readers.text;
    this.number = readers.number;
    this.bytes = readers.bytes;
  }

  abstract fields(): Member<T>[];

  // Those without arguments. A list in a hook file can also name one that isn't in this list, if only some are, e.g. the
  // properties of an Objective-C class.
  methods(): Member<T>[] {
    return [];
  }
  methodNamed(_name: string): Member<T> | undefined {
    return undefined;
  }

  can(...readers: (keyof ValueReaders<T>)[]): boolean {
    return readers.some((name) => this.readers[name] !== undefined);
  }

  get elementType(): string | undefined {
    return this.readers.elementType;
  }
  bitCountOf(value: T): number {
    const { bitCount } = this.readers;
    const count = typeof bitCount === "function" ? bitCount(value) : bitCount;
    if (count === undefined) throw new Error("it is no integer");
    return count;
  }

  // For a decoder that would only show a part of the data without a length.
  requireLength(): void {
    if (this.readers.needsLength) throw new MissingLengthError("it needs a 'slice' with a 'length', as a pointer doesn't say how much it points to");
  }

  // Also of bytes.
  toText(value: T, settings: ReadSettings): Cut<string> | null | undefined {
    if (this.text) return this.text(value, settings.maxLength, settings.slice);
    const bytes = this.reader("bytes", "text and no bytes")(value, settings.maxLength, settings.slice);
    return textOfBytes(bytes[0], bytes[1]);
  }
  // Also of a text, as UTF-8.
  toBytes(value: T, settings: ReadSettings): Cut<Uint8Array> {
    if (this.bytes) return this.bytes(value, settings.maxLength, settings.slice);
    if (this.text && this.readers.isText) return utf8BytesOf(this.text(value, settings.maxLength, settings.slice) ?? ["", false], settings.maxLength);
    return this.reader("bytes", "bytes")(value, settings.maxLength, settings.slice);
  }
  toNumber(value: T): unknown {
    if (this.number) return this.number(value);
    return this.reader("number", "number")(value);
  }
  toBits(value: T): UInt64 {
    return this.reader("bits", "bits")(value);
  }
  toList(value: T, { maxItems, slice }: ReadSettings, visit: VisitElement<T>): HasMore {
    return this.reader("list", "elements")(value, maxItems, visit, slice);
  }
  toNumbers(value: T, { maxItems, slice }: ReadSettings): Cut<unknown[]> {
    return this.reader("numbers", "numbers")(value, maxItems, slice);
  }
  toMap(value: T, { maxItems }: ReadSettings, visit: VisitEntry<T>): HasMore | undefined {
    return this.reader("map", "entries")(value, maxItems, visit);
  }
  toPointee(pointer: T, { slice }: ReadSettings): T | Placeholder {
    return this.reader("pointee", "pointee")(pointer, slice);
  }
  toReference(value: T): unknown {
    return (this.readers.reference ?? this.reader("classAndId", "reference"))(value);
  }
  toObjectId(value: T): unknown {
    return this.reader("identity", "id")(value);
  }

  protected reader<TName extends keyof ValueReaders<T>>(name: TName, what: string): NonNullable<ValueReaders<T>[TName]> {
    const reader = this.readers[name];
    if (reader === undefined) throw new Error(`${logTypeName(this.type)} has no ${what}`);
    return reader;
  }
}

// For a decoder that a part of the bytes is no use to, e.g. for a hash.
export function allBytes<T>(converter: BaseValueConverter<T>, value: T, settings: DecodingLimits & ReadSettings): Uint8Array {
  const { maxBytesRead } = settings;
  const [bytes, hasMore] = converter.toBytes(value, { ...settings, maxLength: maxBytesRead });
  if (hasMore) throw new Error(`it has more than ${maxBytesRead} bytes, the limit of 'maxBytesRead'`);
  return bytes;
}
