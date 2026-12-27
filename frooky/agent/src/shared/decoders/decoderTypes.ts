import type { BaseDecoderSettings, DecoderChoice, Slice } from "../frookySettings";
import type { DecoderArgRole, DecoderArgValues } from "./decoderArgs";
import type { BaseDecoderResolver } from "./baseDecoderResolver";

export interface ValueSettings extends Partial<BaseDecoderSettings> {
  decoder?: DecoderChoice;
  slice?: Slice;
}

export type SettingsByType = Readonly<Record<string, ValueSettings>>;

// Where it is said how a value is shown. The hook file always wins, then the registry, then the rules of the language.
export type SettingsOrigin = "hookFile" | "registry" | "rules";

// What is said about this one value, e.g. a parameter, a field or an element of a list, and not about its type.
export type OwnSettings = Readonly<Partial<Record<SettingsOrigin, ValueSettings>>>;

export interface InheritedLimits extends BaseDecoderSettings {
  objectLevelsLeft?: number;
}

export type Decode<T> = (value: T, slice?: DecoderArgValues) => unknown;

export interface DecoderContext<T> {
  type: string;
  // Where the decoder is named, and for which type, e.g. java.security.Key for a SecretKeySpec.
  origin: SettingsOrigin;
  forType: string;
  options?: any;
  settings: InheritedLimits & ValueSettings;
  // What frooky knows about the type, from the registry and the rules.
  entry: TypeEntry<T>;
  resolver: BaseDecoderResolver<T>;
}

// Returns undefined for a type that the decoder doesn't fit.
export interface DecoderFactory {
  (context: DecoderContext<any>): Decode<any> | undefined;
  sliceRoles?: readonly DecoderArgRole[];
  // Of a decoder in a registry: the methods that run while it shows an object, which the app can have replaced.
  calls?: readonly string[];
}

type HasMore = boolean;

// Shown in place of an element or a pointee that can't be read, e.g. `[not unpacked yet]`.
export class Placeholder {
  constructor(readonly text: string) {}
}

// What frooky knows about a type: an entry of a registry, or what a rule of the language gives for a type without one. It says
// which decoder shows a value, and how to get the data for it. A function that returns undefined has nothing for this value,
// e.g. the text of a Swift enum with a payload.
export interface TypeEntry<T> extends ValueSettings {
  // Of all elements or of the pointee, if only the declaration says it.
  elementType?: string;
  list?: (value: T, limit: number, visit: (element: T | Placeholder, type?: string) => void, slice?: DecoderArgValues) => HasMore;
  map?: (value: T, limit: number, visit: (key: T | string, element: T | Placeholder, type?: string, keyType?: string) => void) => HasMore | undefined;
  text?: (value: T, limit: number, slice?: DecoderArgValues) => string | null | undefined;
  bytes?: (value: T, limit: number, slice?: DecoderArgValues) => [bytes: Uint8Array, hasMore: HasMore];
  // The elements of a list of numbers as `number` shows them, all at once.
  numbers?: (value: T, limit: number, slice?: DecoderArgValues) => [numbers: unknown[], hasMore: HasMore];
  number?: (value: T) => unknown;
  pointee?: (pointer: T, slice?: DecoderArgValues) => T | Placeholder;
  // An object by its class and id, or a pointer by its address. Other values have none, e.g. a Swift struct.
  reference?: (value: T) => unknown;
  bits?: (value: T) => UInt64;
  // How many of them a type with less than 32 has.
  bitCount?: number;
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
  // Of a value in another language, e.g. in a field that a class declares in Swift. `read` then gives a value of this resolver.
  resolver?: BaseDecoderResolver<any>;
  slice?(object: T): DecoderArgValues;
  isAvailable?(object: T): boolean;
  read(object: T): T | Placeholder | null;
}
