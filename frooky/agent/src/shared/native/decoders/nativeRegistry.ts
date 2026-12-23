import type { SystemConstants } from "../../decoders/constantNames";
import type { ValueSettings } from "../../decoders/decoderTypes";
import type { Content, ValueReader } from "../../decoders/valueReader";
import type { SetValue } from "../../frookySettings";
import type { KnownLibrary } from "../knownFunctions";
import type { KnownStruct } from "../nativeStructs";

// Objects of another language that C functions get and return, e.g. a `jstring` or a `CFStringRef`.
export interface NativeObjects extends Pick<ValueReader<NativePointer>, "shownType" | "classNamedBy"> {
  // Whether a type of C, without qualifiers, or one that runtimeType() gives, is one of an object.
  isType(type: string): boolean;
  contentOf(type: string): Content<NativePointer>;
  // Of objects that are shown by their class: the class of one, its names in `types`, and what frooky knows about it.
  runtimeType?(declared: string | undefined): ((object: NativePointer) => string) | undefined;
  typeNames?(type: string): string[] | undefined;
  settingsOf?(className: string): ValueSettings | undefined;
  // Whether an address in memory that may not be initialized is one of an object.
  isObject?(address: NativePointer, type: string): boolean;
  // What `set` writes in a call. Throws SetNotSupported for a value that the type can't have.
  create?(type: string, value: SetValue): () => NativePointer;
}

// What frooky knows about the C types and functions of a platform: androidNativeRegistry.ts and iosNativeRegistry.ts. Each
// has all of its platform, also what the other one has too, so that the scripts for the SDKs can write it.
export interface NativeRegistry {
  // As in `types` of a hook file: the type that a name stands for, or the fields of a struct. Or the decoder for a pointer
  // to a struct.
  types: Readonly<Record<string, string | KnownStruct>>;
  // The type of an enum, of which there are too many for `types`.
  enumType?(name: string): string | undefined;
  objects?: NativeObjects;
  // The functions that a hook needs no `params` and `returns` for.
  functions: readonly KnownLibrary[];
  // Of this architecture.
  constants?: SystemConstants;
}

export const EMPTY_NATIVE_REGISTRY: NativeRegistry = { types: {}, functions: [] };
