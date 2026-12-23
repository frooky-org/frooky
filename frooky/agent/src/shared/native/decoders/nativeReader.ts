import { formatBytes } from "../../bytes";
import type { DecoderArgValues } from "../../decoders/decoderArgs";
import { countArg } from "../../decoders/decoderArgs";
import type { InheritedLimits, ValueSettings } from "../../decoders/decoderTypes";
import type { Content, Member, ValueReader, ViewName } from "../../decoders/valueReader";
import { OBJECT_LIMITS, Placeholder } from "../../decoders/valueReader";
import { StructLayouts } from "../nativeStructs";
import type { CTypes, TypeShape } from "../nativeTypes";
import { typeParts } from "../nativeTypes";
import type { FridaFundamentalType } from "./nativeFridaType";
import type { NativeObjects } from "./nativeRegistry";
import { bitsInRegister, numberInRegister, readBits, readBytes, readUpToZero, utf16Text } from "./nativeMemory";

type NativeView<TName extends "text" | "list" | "bytes"> = NonNullable<Content<NativePointer>[TName]>;

// The views that only the pointers of C have.
export interface NativeContent extends Content<NativePointer> {
  utf16?: NativeView<"text">;
  listUpToNull?: NativeView<"list">;
}

const BUFFER_TYPES = new Set<FridaFundamentalType>(["void", "uchar", "int8", "uint8"]);

const addressText = (value: NativePointer): string => value.toString();

const numberContent = (type: FridaFundamentalType): Content<NativePointer> => ({
  shows: "number",
  number: (value) => numberInRegister(value, type),
  bits: (value) => bitsInRegister(value, type),
});

const isUnknown = (shape: TypeShape): boolean => shape.kind === "unknown" || (shape.kind === "value" && shape.type === "void");

// A number is the bits of its register, and a struct or an array its address.
export class NativeReader implements ValueReader<NativePointer> {
  private readonly layouts: StructLayouts;
  private readonly objects?: NativeObjects;

  constructor(readonly types: CTypes) {
    this.layouts = new StructLayouts(types);
    this.objects = types.registry.objects;
  }

  isNull(value: NativePointer, type: string | undefined): boolean {
    // A number can be 0 too.
    return value.isNull() && (type === undefined || ["pointer", "array", "struct", "object"].includes(this.types.shapeOf(type).kind));
  }

  // In C, only the declaration says what a value is. An object also has a class.
  runtimeType(declared: string | undefined): ((object: NativePointer) => string) | undefined {
    if (declared !== undefined && this.types.shapeOf(declared).kind !== "object") return undefined;
    return this.objects?.runtimeType?.(declared && this.types.resolve(declared));
  }

  typeNames(type: string, declared?: string): string[] {
    const classNames = this.objects?.typeNames?.(type);
    if (!classNames) return this.types.namesOf(type);
    if (declared === undefined) return classNames;
    // `NSData *` only repeats a class, and the one of the object is closer.
    return [...this.types.namesOf(declared).filter((name) => !name.includes("*")), ...classNames];
  }

  shownType(type: string): string | undefined {
    return this.objects?.shownType?.(type);
  }

  classNamedBy(declared: string): string | undefined {
    return this.types.shapeOf(declared).kind === "object" ? this.objects?.classNamedBy?.(this.types.resolve(declared)) : undefined;
  }

  // A struct without known fields, e.g. `struct sockaddr`, is only decoded through the pointer to it.
  nameInHookFile(type: string): string {
    const { name, declarator } = typeParts(type);
    return declarator === "*" && this.types.shapeOf(name).kind === "unknown" ? name : type;
  }

  // E.g. `struct sockaddr *` with fields. The decoder that frooky has for it needs a `slice` that counts bytes, not structs.
  isRedefined(type: string): boolean {
    const { definitions, registry } = this.types;
    const { name, declarator } = typeParts(this.types.resolve(type));
    const known = registry.types[name];
    return declarator === "*" && Object.hasOwn(definitions, name) && typeof known === "object" && "decoder" in known;
  }

  content(type: string, settings: InheritedLimits & ValueSettings): Content<NativePointer> {
    const shape = this.types.shapeOf(type);
    switch (shape.kind) {
      case "value":
        return numberContent(shape.type);
      case "array":
        return this.memoryContent(shape.element, shape.count, settings);
      case "pointer":
        return shape.pointee === undefined ? { shows: "reference", reference: addressText } : this.memoryContent(shape.pointee, undefined, settings);
      case "object":
        return this.objects!.contentOf(this.types.resolve(type));
      case "struct": {
        const { size } = this.layouts.layoutOf(shape.name, shape.definition);
        const content: Content<NativePointer> = { shows: "fields", reference: addressText, bytes: (struct, limit) => readBytes(struct, size, limit) };
        return shape.isNameless ? { ...content, shows: "list", list: this.valuesOfFields(type) } : content;
      }
      case "unknown":
        // Most are enums, which have the size of an int.
        return { ...numberContent("int"), shows: "reference", reference: addressText };
    }
  }

  fields(type: string): Member<NativePointer>[] {
    const shape = this.types.shapeOf(type);
    if (shape.kind === "object") {
      const own = this.types.fieldsOfObject(type).map(({ name, type: fieldType, offset }): Member<NativePointer> => {
        const read = this.valueReader(fieldType);
        return { name, type: fieldType, read: (object) => read(object.add(offset)) };
      });
      return [...own, ...this.types.foreignFieldsOfObject(type).filter(({ name }) => !own.some((field) => field.name === name))];
    }
    if (shape.kind !== "struct") return [];
    const { fields } = this.layouts.layoutOf(shape.name, shape.definition);
    const countIn = (struct: NativePointer, name: string) => {
      const field = fields.find((other) => other.name === name)!;
      return this.countAt(struct.add(field.offset), field.type);
    };
    return fields.map(({ name, type: fieldType, offset, settings: { offset: _, ...settings } }) => {
      const read = this.memoryReader(fieldType);
      return {
        name,
        type: fieldType,
        settings: { [shape.author]: settings },
        ...(settings.slice && {
          slice: (struct) =>
            Object.fromEntries(
              Object.entries(settings.slice!).map(([role, value]) => [role, typeof value === "string" ? countIn(struct, value) : value]),
            ),
        }),
        read: (struct) => read(struct.add(offset)),
      };
    });
  }

  methods(type: string): Member<NativePointer>[] {
    return this.types.shapeOf(type).kind === "object" ? this.types.methodsOfObject(type) : [];
  }

  methodNamed(type: string, name: string): Member<NativePointer> | undefined {
    return this.types.shapeOf(type).kind === "object" ? this.types.methodOfObject(type, name) : undefined;
  }

  // A struct only has the fields that are declared, so `maxDepth` is enough.
  objectLimits(type: string): { fields: number; levels: number } {
    return this.types.shapeOf(type).kind === "object" ? OBJECT_LIMITS : { fields: Infinity, levels: Infinity };
  }

  private valuesOfFields(type: string): NativeView<"list"> {
    const fields = this.fields(type);
    return (struct, limit, visit) => {
      for (const field of fields.slice(0, limit)) visit(field.read(struct)!, field.type);
      return fields.length > limit;
    };
  }

  isSliceable(type: string): boolean {
    const shape = this.types.shapeOf(type);
    return shape.kind === "array" || (shape.kind === "pointer" && shape.pointee !== undefined);
  }

  endsAtTerminator(type: string, decoder: string | undefined): boolean {
    if (decoder !== undefined) return decoder === "string" || decoder === "utf16";
    const shape = this.types.shapeOf(type);
    return shape.kind === "pointer" && shape.pointee !== undefined && this.viewOfMemory(shape.pointee, true) === "text";
  }

  private isUtf16(element: string): boolean {
    return this.types.namesOf(element).includes("char16_t");
  }

  private viewOfMemory(element: string, hasLength: boolean): ViewName {
    const shape = this.types.shapeOf(element);
    const type = shape.kind === "value" ? shape.type : undefined;
    if (type === "char" || this.isUtf16(element)) return "text";
    if (hasLength) return isUnknown(shape) || BUFFER_TYPES.has(type!) ? "bytes" : "list";
    if (isUnknown(shape)) return "reference";
    return type === "uchar" ? "text" : "pointee";
  }

  // The memory that a pointer points to, or that an array has. A `slice` counts its elements.
  private memoryContent(element: string, count: number | undefined, { slice: ownSlice }: ValueSettings): NativeContent {
    const shape = this.types.shapeOf(element);
    const size = this.layouts.sizeOf(element);
    const hasLength = count !== undefined || ownSlice?.length !== undefined;
    const readElement = this.memoryReader(element);

    const partOf = (address: NativePointer, slice: DecoderArgValues | undefined, elementSize = size ?? 1) => {
      const offset = countArg(slice, "offset") ?? 0;
      const rest = count === undefined ? undefined : Math.max(count - offset, 0);
      const length = countArg(slice, "length") ?? rest;
      return { start: address.add(offset * elementSize), length, byteLength: length === undefined ? undefined : length * elementSize };
    };
    const bytes: NativeView<"bytes"> = (address, limit, slice) => {
      const { start, byteLength = size ?? 1 } = partOf(address, slice);
      return !hasLength && (size ?? 1) === 1 ? readUpToZero(start, limit) : readBytes(start, byteLength, limit);
    };
    const utf8: NativeView<"text"> = (address, limit, slice) => {
      const { start, byteLength } = partOf(address, slice);
      const [text, hasMore] = slice?.length === undefined ? readUpToZero(start, limit, { count: byteLength }) : readBytes(start, byteLength!, limit);
      return formatBytes(text, "string", hasMore);
    };
    const utf16: NativeView<"text"> = (address, limit, slice) => {
      const { start, byteLength } = partOf(address, slice, size ?? 2);
      const units = byteLength === undefined ? undefined : Math.floor(byteLength / 2);
      return utf16Text(
        ...(slice?.length === undefined ? readUpToZero(start, limit, { unitSize: 2, count: units }) : readBytes(start, units! * 2, limit * 2)),
      );
    };
    const list: NativeView<"list"> = (address, limit, visit, slice) => {
      const { start, length } = partOf(address, slice);
      for (let i = 0; i < Math.min(length!, limit); i++) visit(readElement(start.add(i * size!)), element);
      return length! > limit;
    };
    const listUpToNull: NativeView<"list"> = (address, limit, visit, slice) => {
      const { start } = partOf(address, slice);
      for (let i = 0; ; i++) {
        const pointer = start.add(i * Process.pointerSize).readPointer();
        if (pointer.isNull()) return false;
        if (i === limit) return true;
        visit(pointer, element);
      }
    };
    const readPointee = this.valueReader(element);
    const pointee: Content<NativePointer>["pointee"] = (pointer, slice) => readPointee(partOf(pointer, slice).start);
    // Nobody wants to see the bytes of a pointer, so a decoder for bytes or text is used for what the pointers point to.
    const isPointer = shape.kind === "object" || shape.kind === "pointer";
    return {
      shows: this.viewOfMemory(element, hasLength),
      reference: addressText,
      ...(!isPointer && { bytes, text: this.isUtf16(element) ? utf16 : utf8, utf16 }),
      ...(!isUnknown(shape) && { elementType: element, ...(hasLength ? { list } : { pointee }) }),
      ...(shape.kind === "pointer" && { listUpToNull }),
    };
  }

  private memoryReader(type: string): (address: NativePointer) => NativePointer {
    const { kind } = this.types.shapeOf(type);
    if (kind === "array" || kind === "struct") return (address) => address;
    if (kind === "pointer" || kind === "object") return (address) => address.readPointer();
    const size = this.layouts.sizeOf(type) ?? 4;
    return (address) => readBits(address, size);
  }

  // As memoryReader(), for memory that may not be initialized or that points to a freed object, of which only the address is shown.
  private valueReader(type: string): (address: NativePointer) => NativePointer | Placeholder {
    const read = this.memoryReader(type);
    if (this.types.shapeOf(type).kind !== "object") return read;
    return (address) => {
      const value = read(address);
      return !value.isNull() && this.objects?.isObject?.(value, type) === false ? new Placeholder(addressText(value)) : value;
    };
  }

  // The number in a field of a struct, or the one that the field points to.
  private countAt(address: NativePointer, type: string): unknown {
    const shape = this.types.shapeOf(type);
    const value = this.memoryReader(type)(address);
    if (shape.kind === "value") return numberInRegister(value, shape.type);
    return shape.kind === "pointer" && shape.pointee !== undefined && !value.isNull() ? this.countAt(value, shape.pointee) : null;
  }
}
