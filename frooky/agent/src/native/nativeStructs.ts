import type { NativeDecoderName } from "../shared/frookySettings";
import type { InputStructFieldSettings, InputStructType, InputTypeDefinitions } from "../shared/inputParsing/inputStructTypes";
import { isStructType, structFieldParts } from "../shared/inputParsing/inputStructTypes";
import { FUNDAMENTAL_TYPE_SIZES, parseNativeFridaType } from "./decoders/nativeFridaType";
import type { PlatformCType } from "./nativeTypes";
import { typeParts } from "./nativeTypes";

// A struct of the platform's own API: its fields, or the decoder that reads it, e.g. `sockaddr` by its address family.
export type KnownStruct = InputStructType | { decoder: NativeDecoderName };
export type KnownStructs = Readonly<Record<string, KnownStruct>>;

export type NativeTypeContext = {
  knownStructs?: KnownStructs;
  platformCType?: PlatformCType;
  // Pointers without a `*` in their name that only this platform has, e.g. `CFStringRef`.
  isPlatformType?: (type: string) => boolean;
};

export type TypeShape =
  // `cType` is the type the bits are decoded as, if the field has a name of `types` for it.
  | { kind: "value"; size: number; cType?: string }
  | { kind: "pointer" }
  | { kind: "array"; element: string; count: number; shape: TypeShape }
  | { kind: "struct"; layout: StructLayout };

export type FieldLayout = { name: string; type: string; offset: number; settings: InputStructFieldSettings; shape: TypeShape };
export type StructLayout = { size: number; align: number; fields: FieldLayout[] };

type Definition = string | KnownStruct | undefined;

// A name of the hook file wins over one of the platform.
export function typeDefinition(name: string, types: InputTypeDefinitions | undefined, context: NativeTypeContext): Definition {
  if (types && Object.hasOwn(types, name)) return types[name];
  const cType = context.platformCType?.(name);
  if (cType !== undefined) return cType;
  return context.knownStructs && Object.hasOwn(context.knownStructs, name) ? context.knownStructs[name] : undefined;
}

export function isStructDefinition(definition: Definition): definition is InputStructType {
  return typeof definition === "object" && "fields" in definition && isStructType(definition);
}

const alignUp = (offset: number, align: number): number => Math.ceil(offset / align) * align;

function sizeOf(shape: TypeShape): number {
  if (shape.kind === "value") return shape.size;
  if (shape.kind === "pointer") return Process.pointerSize;
  return shape.kind === "array" ? shape.count * sizeOf(shape.shape) : shape.layout.size;
}

// A C compiler aligns a value to its size, an array to its elements and a struct to its largest field.
function alignOf(shape: TypeShape): number {
  if (shape.kind === "value") return shape.size;
  if (shape.kind === "pointer") return Process.pointerSize;
  return shape.kind === "array" ? alignOf(shape.shape) : shape.layout.align;
}

const ARRAY = /^(.*?)\s*\[\s*(\d+)\s*\]$/;

class StructLayouts {
  // The structs being laid out, as one that contains itself by value has no size.
  private readonly open: string[] = [];

  constructor(
    private readonly types: InputTypeDefinitions | undefined,
    private readonly context: NativeTypeContext,
  ) {}

  layoutOf(name: string, definition: InputStructType): StructLayout {
    if (this.open.includes(name)) throw Error(`'${name}' contains itself. A struct can only have a pointer to itself, e.g. '${name} *'`);
    this.open.push(name);
    const fields: FieldLayout[] = [];
    let end = 0;
    let align = 1;
    for (const field of definition.fields) {
      const { type, name: fieldName, settings } = structFieldParts(field);
      if (fields.some((other) => other.name === fieldName)) throw Error(`'${name}' has two fields '${fieldName}'`);
      const shape = this.shapeOf(type, `field '${fieldName}' of '${name}'`);
      const offset = settings.offset ?? alignUp(end, alignOf(shape));
      fields.push({ name: fieldName, type, offset, settings, shape });
      end = Math.max(end, offset + sizeOf(shape));
      align = Math.max(align, alignOf(shape));
    }
    this.open.pop();
    const size = definition.size ?? alignUp(end, align);
    if (size < end) throw Error(`'${name}' has 'size: ${size}', but its fields need ${end} bytes`);
    return { size, align, fields };
  }

  private shapeOf(type: string, where: string): TypeShape {
    const unqualified = type
      .replace(/\b(const|volatile)\b/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const array = ARRAY.exec(unqualified);
    if (array) {
      const count = Number(array[2]);
      if (count === 0) throw Error(`The ${where} is an array without elements ('${type}')`);
      if (array[1].includes("[")) throw Error(`The ${where} is an array of arrays ('${type}'), which frooky can't decode`);
      return { kind: "array", element: array[1], count, shape: this.shapeOf(array[1], where) };
    }
    if (unqualified.includes("[")) throw Error(`The ${where} is an array without a length ('${type}'), which frooky can't decode`);
    if (unqualified.includes("*")) return { kind: "pointer" };
    const definition = typeDefinition(unqualified, this.types, this.context);
    if (isStructDefinition(definition)) return { kind: "struct", layout: this.layoutOf(unqualified, definition) };
    if (typeof definition === "object") throw Error(`The ${where} is a '${type}' by value, of which frooky only decodes a pointer`);
    const cType = definition ?? unqualified;
    const fridaType = parseNativeFridaType(cType);
    if (typeof fridaType === "object" || this.context.isPlatformType?.(cType)) return { kind: "pointer" };
    if (fridaType === undefined || fridaType === "void") {
      const hint = definition === undefined ? "" : `, which 'types' says is '${definition}'`;
      throw Error(`frooky doesn't know the type '${type}' of the ${where}${hint}. Use a basic type, a pointer, or a struct or a name of 'types'`);
    }
    return { kind: "value", size: FUNDAMENTAL_TYPE_SIZES[fridaType], ...(definition !== undefined && { cType }) };
  }
}

export function structLayout(
  name: string,
  definition: InputStructType,
  types: InputTypeDefinitions | undefined,
  context: NativeTypeContext,
): StructLayout {
  return new StructLayouts(types, context).layoutOf(name, definition);
}

// A pointer to a struct, or a pointer to such a pointer as an out parameter has it.
export function structPointer(
  type: string,
  types: InputTypeDefinitions | undefined,
  context: NativeTypeContext,
): { name: string; definition: KnownStruct; pointers: number } | undefined {
  const { name, declarator } = typeParts(type);
  const pointers = declarator.replace(/\s/g, "").length;
  if (pointers === 0 || pointers > 2 || /[^*\s]/.test(declarator)) return undefined;
  const definition = typeDefinition(name, types, context);
  return typeof definition === "object" ? { name, definition, pointers } : undefined;
}
