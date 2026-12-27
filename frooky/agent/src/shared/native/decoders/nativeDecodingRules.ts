import { countText } from "../../decoders/decodedText";
import { formatBytes } from "../../bytes";
import type { DecoderArgValues } from "../../decoders/decoderArgs";
import { countArg } from "../../decoders/decoderArgs";
import type { TypeEntry, ValueSettings } from "../../decoders/decoderTypes";
import type { TypeShape } from "../nativeTypes";
import type { NativeDecoderResolver } from "./nativeDecoderResolver";
import type { FridaFundamentalType } from "./helpers/nativeFridaType";
import { FUNDAMENTAL_TYPE_SIZES } from "./helpers/nativeFridaType";
import { bitsInRegister, numberInRegister, readBytes, readNumbers, readUpToZero, utf16Text } from "./helpers/nativeMemory";

type NativeRead<TName extends "text" | "list" | "bytes" | "numbers"> = NonNullable<TypeEntry<NativePointer>[TName]>;

// The functions that only the pointers of C have.
export interface NativeTypeEntry extends TypeEntry<NativePointer> {
  utf16?: NativeRead<"text">;
  listUpToNull?: NativeRead<"list">;
}

const BUFFER_TYPES = new Set<FridaFundamentalType>(["void", "uchar", "int8", "uint8"]);

const addressText = (value: NativePointer): string => value.toString();

const numberRule = (type: FridaFundamentalType): TypeEntry<NativePointer> => ({
  decoder: "number",
  number: (value) => numberInRegister(value, type),
  text: (value) => String(numberInRegister(value, type)),
  bits: (value) => bitsInRegister(value, type),
  ...(FUNDAMENTAL_TYPE_SIZES[type] < 4 && { bitCount: FUNDAMENTAL_TYPE_SIZES[type] * 8 }),
});

const isUnknown = (shape: TypeShape): boolean => shape.kind === "unknown" || (shape.kind === "value" && shape.type === "void");

const isUtf16 = ({ types }: NativeDecoderResolver, element: string): boolean => types.namesOf(element).includes("char16_t");

export function decoderOfMemory(resolver: NativeDecoderResolver, element: string, hasLength: boolean): string {
  const shape = resolver.types.shapeOf(element);
  const type = shape.kind === "value" ? shape.type : undefined;
  if (type === "char" || isUtf16(resolver, element)) return "string";
  if (hasLength) return isUnknown(shape) || BUFFER_TYPES.has(type!) ? "bytes" : "elements";
  if (isUnknown(shape)) return "reference";
  return type === "uchar" ? "string" : "elements";
}

// The memory that a pointer points to, or that an array has. A `slice` counts its elements.
function memoryRule(
  resolver: NativeDecoderResolver,
  element: string,
  count: number | undefined,
  { slice: ownSlice }: ValueSettings,
): NativeTypeEntry {
  const shape = resolver.types.shapeOf(element);
  const size = resolver.layouts.sizeOf(element);
  const hasLength = count !== undefined || ownSlice?.length !== undefined;
  const readElement = resolver.memoryReader(element);

  const partOf = (address: NativePointer, slice: DecoderArgValues | undefined, elementSize = size ?? 1) => {
    const offset = countArg(slice, "offset") ?? 0;
    const rest = count === undefined ? undefined : Math.max(count - offset, 0);
    const length = countArg(slice, "length") ?? rest;
    return { start: address.add(offset * elementSize), length, byteLength: length === undefined ? undefined : length * elementSize };
  };
  const bytes: NativeRead<"bytes"> = (address, limit, slice) => {
    const { start, byteLength = size ?? 1 } = partOf(address, slice);
    return !hasLength && (size ?? 1) === 1 ? readUpToZero(start, limit) : readBytes(start, byteLength, limit);
  };
  const utf8: NativeRead<"text"> = (address, limit, slice) => {
    const { start, byteLength } = partOf(address, slice);
    const [text, hasMore] = slice?.length === undefined ? readUpToZero(start, limit, { count: byteLength }) : readBytes(start, byteLength!, limit);
    return formatBytes(text, "string", hasMore);
  };
  const utf16: NativeRead<"text"> = (address, limit, slice) => {
    const { start, byteLength } = partOf(address, slice, size ?? 2);
    const units = byteLength === undefined ? undefined : Math.floor(byteLength / 2);
    return countText(
      utf16Text(
        ...(slice?.length === undefined ? readUpToZero(start, limit, { unitSize: 2, count: units }) : readBytes(start, units! * 2, limit * 2)),
      ),
    );
  };
  const list: NativeRead<"list"> = (address, limit, visit, slice) => {
    const { start, length } = partOf(address, slice);
    for (let i = 0; i < Math.min(length!, limit); i++) visit(readElement(start.add(i * size!)), element);
    return length! > limit;
  };
  const numberType = shape.kind === "value" ? shape.type : undefined;
  const numbers: NativeRead<"numbers"> = (address, limit, slice) => {
    const { start, length } = partOf(address, slice);
    return [readNumbers(start, Math.min(length!, limit), numberType!), length! > limit];
  };
  const listUpToNull: NativeRead<"list"> = (address, limit, visit, slice) => {
    const { start } = partOf(address, slice);
    for (let i = 0; ; i++) {
      const pointer = start.add(i * Process.pointerSize).readPointer();
      if (pointer.isNull()) return false;
      if (i === limit) return true;
      visit(pointer, element);
    }
  };
  const readPointee = resolver.safeMemoryReader(element);
  const pointee: TypeEntry<NativePointer>["pointee"] = (pointer, slice) => readPointee(partOf(pointer, slice).start);
  // Nobody wants to see the bytes of a pointer, so a decoder for bytes or text is used for what the pointers point to.
  const isPointer = shape.kind === "object" || shape.kind === "pointer";
  return {
    decoder: decoderOfMemory(resolver, element, hasLength),
    reference: addressText,
    ...(!isPointer && { bytes, text: isUtf16(resolver, element) ? utf16 : utf8, utf16 }),
    ...(!isUnknown(shape) && { elementType: element, ...(hasLength ? { list, ...(numberType && { numbers }) } : { pointee }) }),
    ...(shape.kind === "pointer" && { listUpToNull }),
  };
}

function valuesOfFields(resolver: NativeDecoderResolver, type: string): NativeRead<"list"> {
  const fields = resolver.fields(type);
  return (struct, limit, visit) => {
    for (const field of fields.slice(0, limit)) visit(field.read(struct)!, field.type);
    return fields.length > limit;
  };
}

// How a value is shown, by the form of its type: a number, a pointer, an array or a struct.
export function ruleFor(resolver: NativeDecoderResolver, type: string, settings: ValueSettings): TypeEntry<NativePointer> {
  const shape = resolver.types.shapeOf(type);
  switch (shape.kind) {
    case "value":
      return numberRule(shape.type);
    case "array":
      return memoryRule(resolver, shape.element, shape.count, settings);
    case "pointer":
      return shape.pointee === undefined
        ? { decoder: "reference", reference: addressText }
        : memoryRule(resolver, shape.pointee, undefined, settings);
    case "object":
      return resolver.objects!.ruleFor(resolver.types.resolve(type));
    case "struct": {
      const { size } = resolver.layouts.layoutOf(shape.name, shape.definition);
      const rule: TypeEntry<NativePointer> = { decoder: "fields", reference: addressText, bytes: (struct, limit) => readBytes(struct, size, limit) };
      return shape.isNameless ? { ...rule, decoder: "elements", list: valuesOfFields(resolver, type) } : rule;
    }
    case "unknown":
      // Most are enums, which have the size of an int.
      return { ...numberRule("int"), decoder: "reference", reference: addressText };
  }
}
