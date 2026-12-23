import type { DecoderArgValues } from "./decoderArgs";
import type { DecoderContext, InheritedLimits, OwnSettings, ValueLookup, ValueSettings } from "./decoderTypes";

type HasMore = boolean;

// Shown in place of an element or a pointee that can't be read, e.g. `[not unpacked yet]`.
export class Placeholder {
  constructor(readonly text: string) {}
}

export type ViewName = "list" | "map" | "text" | "bytes" | "number" | "pointee" | "fields" | "reference";

// The views that the values of a type have. Without a decoder, a value is shown as the first one of `shows` that it has, or as
// its `reference`. A view that returns undefined is none of this value, e.g. the text of a Swift enum with a payload.
export interface Content<T> {
  shows: ViewName | readonly ViewName[];
  // Of all elements or of the pointee, if only the declaration says it.
  elementType?: string;
  list?: (value: T, limit: number, visit: (element: T | Placeholder, type?: string) => void, slice?: DecoderArgValues) => HasMore;
  map?: (value: T, limit: number, visit: (key: T | string, element: T | Placeholder, type?: string, keyType?: string) => void) => HasMore | undefined;
  text?: (value: T, limit: number, slice?: DecoderArgValues) => string | null | undefined;
  bytes?: (value: T, limit: number, slice?: DecoderArgValues) => [bytes: Uint8Array, hasMore: HasMore];
  number?: (value: T) => unknown;
  pointee?: (pointer: T, slice?: DecoderArgValues) => T | Placeholder;
  // An object by its class and hash code, or a pointer by its address. Other values have none, e.g. a Swift struct.
  reference?: (value: T) => unknown;
  bits?: (value: T) => UInt64;
  // An `ObjectId`, or what is shown for a value without one.
  identity?: (value: T) => unknown;
}

export interface Member<T> {
  name: string;
  type: string;
  // What a registry shows it as, e.g. `name` for getName().
  label?: string;
  // A wildcard doesn't select it.
  onlyByFullName?: boolean;
  settings?: OwnSettings;
  // Of a value in another language, e.g. in a field that a class declares in Swift. `read` then gives a value of this lookup.
  lookup?: ValueLookup<any>;
  slice?(object: T): DecoderArgValues;
  read(object: T): T | Placeholder | null;
}

// Of an object that is shown by its fields without a decoder, see `objectLimits()`.
export const OBJECT_LIMITS = { fields: 50, levels: 2 };

// All that the shared decoders ask a language about its values.
export interface ValueReader<T> {
  isNull(value: T, type: string | undefined): boolean;
  // Undefined if only the declaration says what a value is, as in C.
  runtimeType?(declared: string | undefined): ((value: T) => string) | undefined;
  // The value itself, if it is in an object that says its type at runtime.
  opened?(value: T): T;
  // The closest first: the type itself, then what it extends, implements or stands for.
  typeNames(type: string, declared?: string): string[];
  // How an event names a type at runtime, if this isn't its name, e.g. NSString for a private subclass of it.
  shownType?(type: string): string | undefined;
  // The class that a declared type names well enough, so that an event doesn't name that of the value.
  classNamedBy?(declared: string): string | undefined;
  // Which of the names in `types` of the hook file means this type, if this isn't only its own name.
  nameInHookFile?(type: string, names: readonly string[]): string | undefined;
  // Whether the hook file describes this type in another way than frooky, so that what frooky says about one value of it is wrong.
  isRedefined?(type: string): boolean;
  content(type: string, settings: InheritedLimits & ValueSettings): Content<T>;
  fields(type: string): Member<T>[];
  // Those without arguments that `call` can call. A list in the hook file can also name one that isn't in this list, if only
  // some are, e.g. the properties of an Objective-C class.
  methods?(type: string): Member<T>[];
  methodNamed?(type: string, name: string): Member<T> | undefined;
  runsAppCode?(type: string, declaredBy: string): boolean;
  isSame?(object: T, value: T): boolean;
  namedConstants?(context: DecoderContext<T>, asBits: boolean): Record<string, number> | undefined;
  isSliceable(type: string): boolean;
  endsAtTerminator?(type: string, decoder: string | undefined): boolean;
  // An object with more fields, or in more objects than `levels`, isn't shown by its fields without a decoder.
  objectLimits(type: string): { fields: number; levels: number };
  freeingReferences?<R>(read: () => R): R;
}
