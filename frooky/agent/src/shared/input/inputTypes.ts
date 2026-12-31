import type { SettingsByType, ValueSettings } from "../decoders/framework/decoderTypes";
import type { DecoderArgCount } from "../frookySettings";
import type { NativeValueType } from "./inputDecodableTypes";
import { toJavaTypeName } from "./inputJavaNames";
import type { InputJavaDecoding, InputNativeDecoding, InputObjcDecoding, InputSwiftDecoding } from "./inputSettings";
import { assertNoSdkEnum } from "./inputSettings";
import type { InputCStruct, InputStructType, InputTypeDefinitions } from "./inputStructTypes";

/**
 * The part of the memory that every value of a type points to, in numbers only, as a type has no parameters to name. At
 * least one of the two is needed.
 *
 * @minProperties 1
 * @public
 */
export interface TypeSlice {
  /** How many elements the data has. */
  length?: DecoderArgCount;

  /** How many elements to skip before the data. Default: `0`. */
  offset?: DecoderArgCount;
}

/**
 * How all values of a C type are decoded.
 *
 * @public
 */
export interface InputNativeTypeSettings extends InputNativeDecoding {
  /** The part of the memory a pointer points to that holds the data, in numbers only, e.g. `{ length: 16 }`. */
  slice?: TypeSlice;
}

/**
 * How all values of a type are decoded, with the decoders of any kind of hook. frooky leaves out one that the hook doesn't
 * have.
 *
 * @public
 */
export type InputTypeDecoding = InputJavaDecoding | InputNativeDecoding | InputObjcDecoding | InputSwiftDecoding;

/**
 * The name of a type:
 *
 * | Language    | Name                                                  | Example                                                       |
 * |-------------|-------------------------------------------------------|---------------------------------------------------------------|
 * | C           | A type or a struct, without `*` and `const`           | `GLfloat`, `struct point`                                     |
 * | Java        | A class, an interface or an array                     | `com.example.Session`, `Session` in any package, `byte[]`     |
 * | Objective-C | A class, without `*`                                  | `NSData`                                                      |
 * | Swift       | A type as in the source code, also without its module | `MyApp.Credentials`, `Credentials`, `Data`, `[UInt8]`         |
 *
 * @pattern ^(?:[A-Za-z_](?:[A-Za-z0-9_ :<>,]*[A-Za-z0-9_>])?|[^\s*./;\[\]<>():,\x00-\x1f\x7f-\x9f]+(?:\.[^\s*./;\[\]<>():,\x00-\x1f\x7f-\x9f]+)*(?:\[\])*|[A-Za-z_][\w.]*<[\w.:<>, \[\]?]+>|\[[A-Za-z_][\w.:<>, \[\]?]*\])$
 * @public
 */
export type InputTypeName = string;

/**
 * What `types` says about a type:
 *
 * | You want to say                    | Form                                | Example                                                          |
 * |------------------------------------|-------------------------------------|------------------------------------------------------------------|
 * | How the values of a type are shown | Settings                            | `com.example.Session: { decoder: { fields: [token] } }`          |
 * | What a C type stands for           | The type                            | `GLfloat: float`                                                 |
 * | Both                               | The type with settings              | `uuid_t: [unsigned char *, { decoder: hex, slice: { length: 16 } }]` |
 * | What a C struct looks like         | Its fields, or its declaration in C | `struct point: { fields: [[int, x], [int, y]] }`                 |
 *
 * @public
 */
export type InputType =
  // Two strings in TypeScript, but two patterns in the JSON schema.
  // oxlint-disable-next-line typescript/no-duplicate-type-constituents
  NativeValueType | InputCStruct | [NativeValueType, InputNativeTypeSettings] | InputStructType | InputTypeDecoding;

/**
 * The `types` of a hook file: what frooky should know about a type, by its name.
 *
 * @public
 */
export type InputTypes = Record<InputTypeName, InputType>;

export interface HookFileTypes {
  definitions: InputTypeDefinitions;
  settings: SettingsByType;
}

export const hasTypes = ({ definitions, settings }: HookFileTypes): boolean =>
  Object.keys(definitions).length > 0 || Object.keys(settings).length > 0;

const readBefore = new WeakMap<InputTypes, HookFileTypes>();

// Once for all kinds of hooks of a hook file, so that a warning about a type is only logged once.
export function readTypes(types: InputTypes = {}): HookFileTypes {
  let read = readBefore.get(types);
  if (!read) readBefore.set(types, (read = definitionsAndSettings(types)));
  return read;
}

function definitionsAndSettings(types: InputTypes): HookFileTypes {
  const definitions: InputTypeDefinitions = {};
  const settings: Record<string, ValueSettings> = {};
  for (const [name, type] of Object.entries(types)) {
    assertNoSdkEnum(type);
    if (typeof type === "string") {
      definitions[name] = type;
    } else if (Array.isArray(type)) {
      const [definition, own] = type;
      settings[name] = own;
      // `int: [int, { decoder: hex }]` only says how an int is shown.
      if (definition !== name) definitions[name] = definition;
    } else if ("fields" in type) {
      const { fields, size, ...own } = type;
      definitions[name] = { fields, ...(size !== undefined && { size }) };
      if (Object.keys(own).length > 0) settings[name] = own;
    } else {
      settings[toJavaTypeName(name)] = type;
    }
  }
  return { definitions, settings };
}
