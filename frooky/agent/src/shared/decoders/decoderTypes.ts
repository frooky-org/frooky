import type { BaseDecoderSettings, DecoderChoice, Slice } from "../frookySettings";
import type { DecoderArgRole, DecoderArgValues } from "./decoderArgs";
import type { Content, ValueReader } from "./valueReader";

export interface ValueSettings extends Partial<BaseDecoderSettings> {
  decoder?: DecoderChoice;
  slice?: Slice;
}

export type SettingsByType = Readonly<Record<string, ValueSettings>>;

// Who says how a value is shown. The hook file always wins over what frooky knows.
export type Author = "hookFile" | "registry";

// What is said about this one value, e.g. a parameter, a field or an element of a list, and not about its type.
export type OwnSettings = Readonly<Partial<Record<Author, ValueSettings>>>;

// What frooky knows about the types of a language, e.g. javaRegistry.ts.
export interface Registry {
  // Of exactly this type, not of one that it extends or stands for.
  settingsOf(type: string): ValueSettings | undefined;
  // Those that a hook file can name, next to the decoders that all languages have.
  decoders: Readonly<Record<string, DecoderFactory>>;
}

export interface InheritedLimits extends BaseDecoderSettings {
  objectLevelsLeft?: number;
}

export type Decode<T> = (value: T, slice?: DecoderArgValues) => unknown;

export interface DecoderContext<T> {
  type: string;
  // Who names the decoder, and for which type, e.g. java.security.Key for a SecretKeySpec.
  author: Author;
  owner: string;
  options?: any;
  settings: InheritedLimits & ValueSettings;
  content: Content<T>;
  lookup: ValueLookup<T>;
}

// Returns undefined for a type that the decoder doesn't fit.
export interface DecoderFactory {
  (context: DecoderContext<any>): Decode<any> | undefined;
  sliceRoles?: readonly DecoderArgRole[];
}

export interface ValueLookup<T> {
  readonly reader: ValueReader<T>;
  readonly declaringClass?: string;
  // Without a type, a value is decoded by its own at runtime, which is then shown too.
  decoderOf(type: string | undefined, own: OwnSettings, around: InheritedLimits): Decode<T>;
  withoutHookFile(): ValueLookup<T>;
  describe(type: string): string;
  warnOnce(message: string, error?: unknown): void;
}
