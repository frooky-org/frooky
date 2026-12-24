import type { Slice } from "../frookySettings";
import type { NativeValueType, ValueName } from "./inputDecodableTypes";
import type { InputNativeDecoding } from "./inputSettings";

/**
 * How a field of a struct is decoded, and where it is. Every field is optional; missing limits are those of the value
 * the struct belongs to.
 *
 * @public
 */
export interface InputStructFieldSettings extends InputNativeDecoding {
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
 * is decoded as an object of its fields, or as its `decoder` says, e.g. `{ fields: [fd] }` for some of them.
 *
 * @public
 */
export interface InputStructType extends InputNativeDecoding {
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

// What the names of C types stand for, without settings.
export type InputTypeDefinitions = Record<string, string | InputStructType>;

type StructField<TSettings> = [string, string] | [string, string, TSettings] | { type: string; name: string; settings?: TSettings };

export function structFieldParts<TSettings extends object>(
  field: StructField<TSettings>,
): { type: string; name: string; settings: Partial<TSettings> } {
  if (Array.isArray(field)) return { type: field[0], name: field[1], settings: field[2] ?? {} };
  return { type: field.type, name: field.name, settings: field.settings ?? {} };
}
