import type { BaseDecoderSettings, DecoderChoice, Slice } from "../../frookySettings";
import type { BaseDecoder } from "../baseDecoder";
import type { BaseDecoderResolver } from "./baseDecoderResolver";
import type { DecoderArgValues, SliceCounts } from "./decoderArgs";
import type { BaseValueConverter, ValueReaders } from "./valueConverter";

export interface ValueSettings extends Partial<BaseDecoderSettings> {
  decoder?: DecoderChoice;
  slice?: Slice;
}

export type SettingsByType = Readonly<Record<string, ValueSettings>>;

// Where it is said how a value is decoded. The hook file always wins, then the registry, then the rules of the language.
export type SettingsOrigin = "hookFile" | "registry" | "rules";

// What is said about this one value, e.g. a parameter, a field or an element of a list, and not about its type.
export type OwnSettings = Readonly<Partial<Record<SettingsOrigin, ValueSettings>>>;

export interface InheritedLimits extends BaseDecoderSettings {
  objectLevelsLeft?: number;
  // Until the highest `maxDepth`, also if a value in this one has a `maxDepth` of its own.
  levelsLeft?: number;
  // The settings of the hook file whose `maxDepth` counts already.
  countedDepths?: readonly ValueSettings[];
}

// The settings of one call. Its `slice` has the numbers of this call.
export type DecodeSettings = Readonly<InheritedLimits & { slice?: SliceCounts }>;

// `owner` is the resolver of the parameter, as several can share a decoder: it warns once about each problem, with the name.
export type Decode<T> = (value: T, slice?: DecoderArgValues, owner?: BaseDecoderResolver<T>) => unknown;

export interface DecoderContext<T> {
  type: string;
  // Where the decoder is named, and for which type, e.g. java.security.Key for a SecretKeySpec.
  origin: SettingsOrigin;
  forType: string;
  options?: any;
  settings: InheritedLimits & ValueSettings;
  // What the hook file says about this one value.
  own?: ValueSettings;
  converter: BaseValueConverter<T>;
  // The name of the decoder that the rules of the language choose for the type.
  defaultDecoder: () => string | undefined;
  resolver: BaseDecoderResolver<T>;
}

export interface DecoderClass {
  new (context: DecoderContext<any>): BaseDecoder<any>;
  readonly decoderName?: string;
  readonly types?: readonly string[];
  readonly calls?: readonly string[];
  readonly isShared?: boolean;
}

// The classes of a folder by their names, as the build lists them in `decoders.generated.ts`.
export type DecoderClasses = Readonly<Record<string, DecoderClass>>;

// How a type is decoded: its decoder, and how to read its values. The rules of a language give one for each type, by what it is
// and not by its name.
export interface TypeRule<T> extends ValueReaders<T> {
  decoder?: DecoderChoice;
}

// The same for a type that a registry knows by its name, with the settings that `types` in a hook file has.
export type KnownType<T> = TypeRule<T> & ValueSettings;

// Shown in place of an element or a pointee that can't be read, e.g. `[not unpacked yet]`.
export class Placeholder {
  constructor(readonly text: string) {}
}

export interface Member<T> {
  name: string;
  type: string;
  // Of a field that one of a subclass hides: its name without the class, which `name` has too, e.g. `com.example.Base.token`.
  hiddenName?: string;
  // What a registry shows it as, e.g. `name` for getName().
  label?: string;
  // A wildcard doesn't select it.
  onlyByFullName?: boolean;
  settings?: OwnSettings;
  // `read` only gives a hint that its type can't be decoded.
  isUndecodable?: boolean;
  // Of a value in another language, e.g. in a field that a class declares in Swift. `read` then gives a value of this resolver.
  resolver?: BaseDecoderResolver<any>;
  slice?(object: T): DecoderArgValues;
  isAvailable?(object: T): boolean;
  read(object: T): T | Placeholder | null;
}
