import type { DecodingLimits, NativeDecoderName, Slice, WithoutBareConstants } from "../frookySettings";
import type { NativeTypeName, NativeValueType, ValueName } from "./inputDecodableTypes";
import type { EnumConstants, InputDecoder } from "./inputSettings";

/**
 * How a field of a struct is decoded, and where it is. Every field is optional; missing limits are those of the value
 * the struct belongs to.
 *
 * @public
 */
export interface InputStructFieldSettings extends Partial<DecodingLimits> {
  /**
   * The decoder to use instead of the one chosen from the type, e.g. `hex`, or `{ constant: { AF_INET: 2 } }`.
   */
  decoder?: InputDecoder<WithoutBareConstants<NativeDecoderName>, EnumConstants>;

  /**
   * The part of an array or a buffer that holds the data, e.g. `{ length: key_len }`. A name is that of another field
   * of the same struct.
   */
  slice?: Slice;

  /**
   * Where the field starts, in bytes from the start of the struct. Without it, the field follows the one before, as a
   * C compiler places it. Needed for a struct of which only some fields are known.
   *
   * @minimum 0
   * @asType integer
   */
  offset?: number;
}

/**
 * A field of a struct in its long form.
 *
 * @public
 */
export interface InputStructFieldObject {
  /** C type of the field, e.g. `int`, `const char *`, `uint8_t[16]` or `struct timeval`. */
  type: NativeValueType;

  /** Name of the field, the key of its value in events. */
  name: ValueName;

  /** Settings for this field only. */
  settings?: InputStructFieldSettings;
}

/**
 * A field of a struct: its type and name, and settings if it needs them, e.g. `[int, fd]`,
 * `["uint8_t *", key, { slice: { length: key_len } }]` or `{ type: int, name: fd }`.
 *
 * @public
 */
export type InputStructField = [NativeValueType, ValueName] | [NativeValueType, ValueName, InputStructFieldSettings] | InputStructFieldObject;

/**
 * A C struct: its fields in the order of its declaration. A parameter, a return value or a field with a pointer to it
 * is decoded as an object of its fields.
 *
 * @public
 */
export interface InputStructType {
  /**
   * The fields, in the order of the declaration in C.
   *
   * @minItems 1
   */
  fields: InputStructField[];

  /**
   * Size of the struct in bytes. Without it, the struct ends after its last field, as a C compiler lays it out. Needed
   * for an array of structs of which only some fields are known.
   *
   * @minimum 1
   * @asType integer
   */
  size?: number;
}

/**
 * A C struct as written in C, e.g. `struct point { int x; int y; };` copied from a header or a decompiler. Each field
 * is a type and a name; a union, a bit-field or a struct declared inside it is not supported. For a `slice` or a
 * `decoder` of a field, write the struct with `fields`.
 *
 * @pattern ^[^{}]*\{[\s\S]*\}[^{}]*$
 * @public
 */
export type InputCStruct = string;

/**
 * The `types` of a hook file: what a type name stands for, a C type or a struct, with its `fields` or as C text.
 *
 * @public
 */
// Both are strings in TypeScript, and two patterns in the JSON schema.
// oxlint-disable-next-line typescript/no-duplicate-type-constituents
export type InputTypeDefinitions = Record<NativeTypeName, NativeValueType | InputCStruct | InputStructType>;

export function isStructType(definition: NativeValueType | InputStructType | undefined): definition is InputStructType {
  return typeof definition === "object" && definition !== null;
}

export function structFieldParts(field: InputStructField): { type: string; name: string; settings: InputStructFieldSettings } {
  if (Array.isArray(field)) return { type: field[0], name: field[1], settings: field[2] ?? {} };
  return { type: field.type, name: field.name, settings: field.settings ?? {} };
}
