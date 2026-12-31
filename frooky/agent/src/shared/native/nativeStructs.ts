import type { Slice, TableDecoderName } from "../frookySettings";
import type { InputStructField, InputStructFieldSettings, InputStructType } from "../input/inputStructTypes";
import { structFieldParts } from "../input/inputStructTypes";
import { FUNDAMENTAL_TYPE_SIZES } from "./decoders/helpers/nativeFridaType";
import type { CTypes } from "./nativeTypes";

type FieldSettings = Omit<InputStructFieldSettings, "decoder"> & { decoder?: InputStructFieldSettings["decoder"] | TableDecoderName };
// A struct of a hook file, or one of the tables.
export type StructDefinition = Omit<InputStructType, "fields"> & { fields: (InputStructField | [string, string, FieldSettings])[] };

// A struct of the platform's own API: its fields, or the decoder of a pointer to it, e.g. `sockaddr`.
export type KnownStruct = StructDefinition | { decoder: TableDecoderName };
export type KnownStructs = Readonly<Record<string, KnownStruct>>;

export type FieldLayout = { name: string; type: string; offset: number; settings: FieldSettings };
export type StructLayout = { size: number; align: number; fields: FieldLayout[] };

const alignUp = (offset: number, align: number): number => Math.ceil(offset / align) * align;

// Where a C compiler places the fields of a struct.
export class StructLayouts {
  private readonly layouts = new Map<string, StructLayout>();

  constructor(private readonly types: CTypes) {}

  // Throws for a struct that has no layout. `outer` are the structs that contain this one.
  layoutOf(name: string, definition: StructDefinition, outer: readonly string[] = []): StructLayout {
    let layout = this.layouts.get(name);
    if (!layout) this.layouts.set(name, (layout = this.createLayout(name, definition, outer)));
    return layout;
  }

  sizeOf(type: string): number | undefined {
    const shape = this.types.shapeOf(type);
    if (shape.kind === "unknown") return undefined;
    return shape.kind === "value" ? FUNDAMENTAL_TYPE_SIZES[shape.type] : this.placeOf(type, `type '${type}'`, []).size;
  }

  private createLayout(name: string, definition: StructDefinition, outer: readonly string[]): StructLayout {
    if (outer.includes(name)) throw Error(`'${name}' contains itself. A struct can only have a pointer to itself, e.g. '${name} *'`);
    const fields: FieldLayout[] = [];
    let end = 0;
    let align = 1;
    for (const field of definition.fields) {
      const { type, name: fieldName, settings } = structFieldParts<FieldSettings>(field);
      if (fields.some((other) => other.name === fieldName)) throw Error(`'${name}' has two fields '${fieldName}'`);
      const place = this.placeOf(type, `field '${fieldName}' of '${name}'`, [...outer, name]);
      const offset = settings.offset ?? alignUp(end, place.align);
      fields.push({ name: fieldName, type, offset, settings });
      end = Math.max(end, offset + place.size);
      align = Math.max(align, place.align);
    }
    for (const { name: fieldName, type, settings } of fields) this.checkSlice(settings.slice, type, `field '${fieldName}' of '${name}'`, fields);
    const size = definition.size ?? alignUp(end, align);
    if (size < end) throw Error(`'${name}' has 'size: ${size}', but its fields need ${end} bytes`);
    return { size, align, fields };
  }

  private placeOf(type: string, where: string, outer: readonly string[]): { size: number; align: number } {
    const shape = this.types.shapeOf(type);
    if (/\[\s*\]/.test(type)) throw Error(`The ${where} is an array without a length ('${type}'), which frooky can't decode`);
    switch (shape.kind) {
      case "pointer":
      case "object":
        return { size: Process.pointerSize, align: Process.pointerSize };
      case "array": {
        if (shape.count === 0) throw Error(`The ${where} is an array without elements ('${type}')`);
        const { size, align } = this.placeOf(shape.element, where, outer);
        return { size: shape.count * size, align };
      }
      case "struct":
        return this.layoutOf(shape.name, shape.definition, outer);
      case "value": {
        const size = FUNDAMENTAL_TYPE_SIZES[shape.type];
        if (shape.type !== "void") return { size, align: size };
        break;
      }
      case "unknown":
        break;
    }
    const [, ...standsFor] = this.types.namesOf(type);
    const hint = standsFor.length > 0 ? `, which stands for '${standsFor.pop()}'` : "";
    throw Error(`frooky doesn't know the type '${type}' of the ${where}${hint}. Use a basic type, a pointer, or a struct or a name of 'types'`);
  }

  private checkSlice(slice: Slice | undefined, type: string, where: string, fields: readonly FieldLayout[]): void {
    if (!slice) return;
    if (!["pointer", "array"].includes(this.types.shapeOf(type).kind))
      throw Error(`The ${where} has a 'slice', which only a pointer or an array can have`);
    for (const [role, value] of Object.entries(slice)) {
      if (typeof value !== "string") continue;
      const setting = `'slice.${role}: ${value}' of the ${where}`;
      const source = fields.find((field) => field.name === value);
      if (!source) throw Error(`${setting} names no field of the struct`);
      if (!this.types.countIn(source.type)) throw Error(`${setting} needs an integer, but '${value}' has the type ${source.type}`);
    }
  }
}
