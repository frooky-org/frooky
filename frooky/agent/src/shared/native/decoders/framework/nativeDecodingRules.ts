import { textOfBytes } from "../../../bytes";
import type { SliceCounts } from "../../../decoders/framework/decoderArgs";
import { sliceBounds } from "../../../decoders/framework/decoderArgs";
import type { TypeRule, ValueSettings } from "../../../decoders/framework/decoderTypes";
import type { ValueReaders } from "../../../decoders/framework/valueConverter";
import type { TypeShape } from "../../nativeTypes";
import type { CMemory } from "../helpers/cMemory";
import type { FridaFundamentalType } from "../helpers/nativeFridaType";
import { FUNDAMENTAL_TYPE_SIZES } from "../helpers/nativeFridaType";
import { bitsInRegister, numberInRegister, readBytes, readNumbers, readUpToZero, utf16Text } from "../helpers/nativeMemory";

type NativeRead<TName extends "text" | "list" | "bytes" | "numbers"> = NonNullable<ValueReaders<NativePointer>[TName]>;

// The functions that only the pointers of C have.
export interface NativeReaders extends ValueReaders<NativePointer> {
  utf16?: NativeRead<"text">;
  listUpToNull?: NativeRead<"list">;
}

type NativeRule = NativeReaders & TypeRule<NativePointer>;

const NO_INTEGERS = new Set<FridaFundamentalType>(["void", "float", "double"]);
const BUFFER_TYPES = new Set<FridaFundamentalType>(["void", "uchar", "int8", "uint8"]);

const addressText = (value: NativePointer): string => value.toString();

const numberRule = (type: FridaFundamentalType): TypeRule<NativePointer> => ({
  decoder: "primitive",
  number: (value) => numberInRegister(value, type),
  text: (value) => [String(numberInRegister(value, type)), false],
  bits: (value) => bitsInRegister(value, type),
  ...(!NO_INTEGERS.has(type) && { bitCount: FUNDAMENTAL_TYPE_SIZES[type] * 8 }),
});

const isUnknown = (shape: TypeShape): boolean => shape.kind === "unknown" || (shape.kind === "value" && shape.type === "void");

const isUtf16 = ({ types }: CMemory, element: string): boolean => types.namesOf(element).includes("char16_t");

export function decoderOfMemory(memory: CMemory, element: string, hasLength: boolean): string {
  const shape = memory.types.shapeOf(element);
  const type = shape.kind === "value" ? shape.type : undefined;
  if (type === "char" || isUtf16(memory, element)) return "string";
  if (hasLength) return isUnknown(shape) || BUFFER_TYPES.has(type!) ? "bytes" : "elements";
  if (isUnknown(shape)) return "reference";
  return type === "uchar" ? "string" : "elements";
}

// The memory that a pointer points to, or that an array has. A `slice` counts its elements.
function memoryRule(memory: CMemory, element: string, count: number | undefined, { slice: ownSlice }: ValueSettings): NativeRule {
  const shape = memory.types.shapeOf(element);
  const size = memory.layouts.sizeOf(element);
  const hasLength = count !== undefined || ownSlice?.length !== undefined;
  const readElement = memory.readerOf(element);
  const numberType = shape.kind === "value" ? shape.type : undefined;
  const decoder = decoderOfMemory(memory, element, hasLength);
  // Without a length, only a text says where it ends. An `unsigned char *` is shown as one, but most are buffers.
  const isText = !hasLength && decoder === "string";
  const isBuffer = !hasLength && (isUnknown(shape) || BUFFER_TYPES.has(numberType!));
  const isNumber = !hasLength && numberType !== undefined && !isText && !isBuffer;

  const partOf = (address: NativePointer, slice: SliceCounts | undefined, elementSize = size ?? 1) => {
    // An array ends where its type says, also if the slice is longer.
    const inArray = count === undefined ? undefined : sliceBounds(slice, count);
    const offset = inArray?.start ?? slice?.offset ?? 0;
    const length = inArray ? inArray.end - inArray.start : slice?.length;
    return { start: address.add(offset * elementSize), length, byteLength: length === undefined ? undefined : length * elementSize };
  };
  const bytes: NativeRead<"bytes"> = (address, limit, slice) => {
    const { start, byteLength = size! } = partOf(address, slice);
    if (!isText) return readBytes(start, byteLength, limit);
    return readUpToZero(start, Math.floor(limit / size!), { unitSize: size as 1 | 2 });
  };
  const utf8: NativeRead<"text"> = (address, limit, slice) => {
    const { start, byteLength } = partOf(address, slice);
    const bytes = slice?.length === undefined ? readUpToZero(start, limit, { count: byteLength }) : readBytes(start, byteLength!, limit);
    return textOfBytes(bytes[0], bytes[1]);
  };
  const utf16: NativeRead<"text"> = (address, limit, slice) => {
    const { start, byteLength } = partOf(address, slice, size ?? 2);
    const units = byteLength === undefined ? undefined : Math.floor(byteLength / 2);
    return utf16Text(
      ...(slice?.length === undefined ? readUpToZero(start, limit, { unitSize: 2, count: units }) : readBytes(start, units! * 2, limit * 2)),
    );
  };
  const list: NativeRead<"list"> = (address, limit, visit, slice) => {
    const { start, length } = partOf(address, slice);
    for (let i = 0; i < Math.min(length!, limit); i++) visit(readElement(start.add(i * size!)), element);
    return length! > limit;
  };
  const numbers: NativeRead<"numbers"> = (address, limit, slice) => {
    const { start, length } = partOf(address, slice);
    return [readNumbers(start, Math.min(length!, limit), numberType!), length! > limit];
  };
  const listUpToNull: NativeRead<"list"> = (address, limit, visit, slice) => {
    const offset = slice?.offset ?? 0;
    // The NULL can come before the offset, e.g. of an `argv` without arguments.
    for (let i = 0; i !== count; i++) {
      const pointer = address.add(i * Process.pointerSize).readPointer();
      if (pointer.isNull()) return false;
      if (i === offset + limit) return true;
      if (i >= offset) visit(pointer, element);
    }
    return false;
  };
  const readPointee = memory.safeReaderOf(element);
  const pointee: ValueReaders<NativePointer>["pointee"] = (pointer, slice) => readPointee(partOf(pointer, slice).start);
  // Nobody wants to see the bytes of a pointer, so a decoder for bytes or text is used for what the pointers point to.
  const isPointer = shape.kind === "object" || shape.kind === "pointer";
  return {
    decoder,
    reference: addressText,
    ...(!isPointer && {
      utf16,
      ...(!isBuffer && { bytes }),
      ...(!isNumber && { text: isUtf16(memory, element) ? utf16 : utf8 }),
      ...(!isNumber && (!hasLength || decoder === "string") && { isText: true }),
      ...((isBuffer || isNumber) && { needsLength: true }),
    }),
    ...(!isUnknown(shape) && !isText && { elementType: element, ...(hasLength ? { list, ...(numberType && { numbers }) } : { pointee }) }),
    ...(shape.kind === "pointer" && { listUpToNull }),
  };
}

function valuesOfFields(memory: CMemory, type: string): NativeRead<"list"> {
  const fields = memory.fieldsOf(type);
  return (struct, limit, visit) => {
    for (const field of fields.slice(0, limit)) visit(field.read(struct)!, field.type);
    return fields.length > limit;
  };
}

// How a value is decoded and read, by the form of its type: a number, a pointer, an array or a struct.
export function ruleFor(memory: CMemory, type: string, settings: ValueSettings): TypeRule<NativePointer> {
  const shape = memory.types.shapeOf(type);
  switch (shape.kind) {
    case "value":
      return numberRule(shape.type);
    case "array":
      return memoryRule(memory, shape.element, shape.count, settings);
    case "pointer":
      return shape.pointee === undefined ? { decoder: "reference", reference: addressText } : memoryRule(memory, shape.pointee, undefined, settings);
    case "object":
      return memory.types.registry.objects!.ruleFor(memory.types.resolve(type));
    case "struct": {
      const { size } = memory.layouts.layoutOf(shape.name, shape.definition);
      const rule: TypeRule<NativePointer> = { decoder: "fields", reference: addressText, bytes: (struct, limit) => readBytes(struct, size, limit) };
      return shape.isNameless ? { ...rule, decoder: "elements", list: valuesOfFields(memory, type) } : rule;
    }
    case "unknown":
      // Most are enums, which have the size of an int.
      return { ...numberRule("int"), decoder: "reference", reference: addressText };
  }
}
