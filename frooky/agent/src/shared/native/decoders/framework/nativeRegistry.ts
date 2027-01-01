import type { SystemConstants } from "../../../decoders/framework/constantNames";
import type { DecoderClasses, TypeRule, ValueSettings } from "../../../decoders/framework/decoderTypes";
import type { ValueReaders } from "../../../decoders/framework/valueConverter";
import type { SetValue } from "../../../frookySettings";
import type { KnownLibrary } from "../../knownFunctions";
import type { KnownStruct } from "../../nativeStructs";

// Objects of another language that C functions get and return, e.g. a `jstring` or a `CFStringRef`.
export interface NativeObjects {
  // Whether a type of C, without qualifiers, or one that runtimeType() gives, is one of an object.
  isType(type: string): boolean;
  ruleFor(type: string): TypeRule<NativePointer>;
  // Before the first hook with such an object is installed, and not while a library loads, as it can hook functions itself.
  prepare?(): void;
  // Whether it is an array, of which a `slice` can select a part.
  isSliceable?(type: string): boolean;
  // Of objects that are decoded by their class: the class of one, its names in `types`, and what frooky knows about it by name.
  runtimeType?(declared: string | undefined): ((object: NativePointer) => string) | undefined;
  typeNames?(type: string): string[] | undefined;
  shownType?(type: string): string | undefined;
  isNamedBy?(declared: string, type: string): boolean;
  settingsOf?(className: string): ValueSettings | undefined;
  readersOf?(className: string): ValueReaders<NativePointer> | undefined;
  runsAppCode?(type: string, declaredBy: string): boolean;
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
  // Those of the platform, next to the ones that all platforms have.
  decoders?: DecoderClasses;
  // The functions that a hook needs no `params` and `returns` for.
  functions: readonly KnownLibrary[];
  // Of this architecture.
  constants?: SystemConstants;
}

export const EMPTY_NATIVE_REGISTRY: NativeRegistry = { types: {}, functions: [] };
