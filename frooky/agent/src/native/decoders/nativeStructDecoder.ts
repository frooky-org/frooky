import { bytesToString, trimIncompleteUtf8Tail } from "../../shared/bytes";
import type { Decoder } from "../../shared/decoders/baseDecoder";
import type { Decodable } from "../../shared/decoders/decodable";
import type { DecodedValue } from "../../shared/decoders/decodedValue";
import type { DecoderArgRole, DecoderArgValues } from "../../shared/decoders/decoderArgs";
import { countArg, DECODER_ARG_ROLES, decoderArgsOf, logDecodeFailure } from "../../shared/decoders/decoderArgs";
import { RecursiveDecoder } from "../../shared/decoders/recursiveDecoder";
import type { BaseDecoderSettings, DecoderSettings } from "../../shared/frookySettings";
import { normalizeValueSettings } from "../../shared/inputParsing/inputSettings";
import { logger } from "../../shared/logger";
import type { FieldLayout, StructLayout } from "../nativeStructs";

type FieldValues = Record<string, unknown>;
type ReadField = (address: NativePointer, values: FieldValues) => unknown;
type FieldReader = { name: string; offset: number; needs: string[]; read: ReadField };

function readBits(address: NativePointer, size: number): NativePointer {
  if (size === 8) return address.readPointer();
  return ptr(size === 4 ? address.readU32() : size === 2 ? address.readU16() : address.readU8());
}

// A `char[N]` holds a text that ends at its first NUL, or fills the array. Plain `char` is text whatever its sign is.
function readCharArray(address: NativePointer, count: number, maxLength: number): string {
  const bytes = new Uint8Array(address.readByteArray(Math.min(count, maxLength + 1)) ?? new ArrayBuffer(0));
  const end = bytes.indexOf(0);
  if (end !== -1) return bytesToString(bytes.subarray(0, end));
  return bytes.length > maxLength ? bytesToString(trimIncompleteUtf8Tail(bytes.subarray(0, maxLength))) + "..." : bytesToString(bytes);
}

export class NativeStructDecoder extends RecursiveDecoder<NativePointer> {
  readonly decoderName = "NativeStructDecoder";
  override readonly sliceRoles: readonly DecoderArgRole[] = DECODER_ARG_ROLES;
  override readonly description =
    "Decodes a pointer to a struct as an object of its fields, each by its type and settings, and an array of structs with a `slice`.";

  // Created with the first struct that is decoded, as a struct can point to one of its own type.
  private readers?: FieldReader[];

  // `pointers` is 1 for a pointer to the struct and 2 for a pointer to such a pointer.
  constructor(
    decodable: Decodable,
    private readonly layout: StructLayout,
    private readonly pointers: number,
    private readonly resolveField: (field: Decodable) => Decoder<NativePointer>,
  ) {
    super(decodable);
    for (const { name, settings } of layout.fields) {
      for (const [role, value] of Object.entries(decoderArgsOf(settings))) {
        if (typeof value === "string" && !layout.fields.some((field) => field.name === value)) {
          throw Error(`'slice.${role}: ${value}' of the field '${name}' of ${this.type} names no field of the struct`);
        }
      }
    }
  }

  protected decodeRecursive(value: NativePointer, childSettings: DecoderSettings, args?: DecoderArgValues): DecodedValue {
    let decoded: unknown;
    try {
      decoded = this.decodePointer(value, childSettings, args);
    } catch (e) {
      logDecodeFailure(`Unable to decode ${this.type}${this.name ? ` '${this.name}'` : ""} at ${value}`, e);
      decoded = null;
    }
    return { type: this.type, name: this.name, value: decoded };
  }

  private decodePointer(value: NativePointer, childSettings: DecoderSettings, args?: DecoderArgValues): unknown {
    let address = value;
    for (let pointers = this.pointers; pointers > 1 && !address.isNull(); pointers--) address = address.readPointer();
    if (address.isNull()) return null;
    const { size } = this.layout;
    const start = address.add((countArg(args, "offset") ?? 0) * size);
    const count = countArg(args, "length");
    if (count === undefined) return this.decodeAt(start, childSettings);
    const { maxItems } = this.settings;
    const items: unknown[] = [];
    for (let i = 0; i < Math.min(count, maxItems); i++) items.push(this.decodeAt(start.add(i * size), childSettings));
    if (count > maxItems) items.push(`[truncated at ${maxItems}]`);
    return items;
  }

  private decodeAt(address: NativePointer, childSettings: DecoderSettings): FieldValues {
    this.readers ??= this.orderedReaders(childSettings);
    const values: FieldValues = {};
    for (const { name, offset, read } of this.readers) values[name] = read(address.add(offset), values);
    return Object.fromEntries(this.layout.fields.map(({ name }) => [name, values[name]]));
  }

  // A field whose `slice` names another one is read after it.
  private orderedReaders(childSettings: DecoderSettings): FieldReader[] {
    const { maxDepth, maxItems, maxLength, byteFormat } = childSettings;
    const inherited: BaseDecoderSettings = { maxDepth, maxItems, maxLength, byteFormat };
    const readers = this.layout.fields.map((field) => this.readerOf(field, inherited));
    return [...readers.filter(({ needs }) => needs.length === 0), ...readers.filter(({ needs }) => needs.length > 0)];
  }

  private readerOf(field: FieldLayout, inherited: BaseDecoderSettings): FieldReader {
    const { name, type, offset, shape } = field;
    const { offset: _offset, ...ownSettings } = field.settings;
    const settings = normalizeValueSettings(ownSettings, inherited);
    const slice = Object.entries(decoderArgsOf(settings)) as [DecoderArgRole, string | number][];
    const needs = slice.map(([, value]) => value).filter((value) => typeof value === "string");
    const argsOf = (values: FieldValues): DecoderArgValues | undefined =>
      slice.length === 0 ? undefined : Object.fromEntries(slice.map(([role, value]) => [role, typeof value === "string" ? values[value] : value]));
    const decodable = (fieldType: string, cType?: string): Decodable => ({
      type: fieldType,
      name,
      settings,
      types: this.decodable.types,
      ...(cType && { cType }),
    });

    let decoder: Decoder<NativePointer> | null | undefined;
    // Resolved with the first value, and only once if frooky can't decode the field.
    const decoderOf = (fieldDecodable: Decodable): Decoder<NativePointer> | null => {
      if (decoder !== undefined) return decoder;
      try {
        decoder = this.resolveField(fieldDecodable);
        const unsupported = slice.find(([role]) => !decoder!.sliceRoles.includes(role));
        if (unsupported) throw Error(`'slice.${unsupported[0]}' doesn't work on it`);
      } catch (e) {
        logger.warn(`The field '${name}' (${type}) of ${this.type} is not decoded: ${e instanceof Error ? e.message : e}`);
        decoder = null;
      }
      return decoder;
    };

    let read: ReadField;
    if (shape.kind === "value") {
      const { size, cType } = shape;
      read = (address) => decoderOf(decodable(type, cType))?.decode(readBits(address, size)).value ?? null;
    } else if (shape.kind === "pointer") {
      read = (address, values) => decoderOf(decodable(type))?.decode(address.readPointer(), argsOf(values)).value ?? null;
    } else if (shape.kind === "array" && settings.decoder === undefined && shape.element === "char") {
      const { count } = shape;
      read = (address) => readCharArray(address, count, settings.maxLength);
    } else if (shape.kind === "array") {
      const { element, count } = shape;
      read = (address) => decoderOf(decodable(`${element} *`))?.decode(address, { length: count }).value ?? null;
    } else {
      read = (address) => decoderOf(decodable(`${type} *`))?.decode(address).value ?? null;
    }
    return { name, offset, needs, read };
  }
}
