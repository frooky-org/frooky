import type { Member } from "../../../decoders/framework/decoderTypes";
import { Placeholder } from "../../../decoders/framework/decoderTypes";
import { StructLayouts } from "../../nativeStructs";
import type { CTypes } from "../../nativeTypes";
import { numberInRegister, readBits } from "./nativeMemory";

// Reads values of C from memory by their type. A number is the bits of its register, and a struct or an array its address.
export class CMemory {
  readonly layouts: StructLayouts;
  private readonly fields = new Map<string, Member<NativePointer>[]>();

  constructor(readonly types: CTypes) {
    this.layouts = new StructLayouts(types);
  }

  fieldsOf(type: string): Member<NativePointer>[] {
    let fields = this.fields.get(type);
    if (!fields) this.fields.set(type, (fields = this.findFields(type)));
    return fields;
  }

  private findFields(type: string): Member<NativePointer>[] {
    const shape = this.types.shapeOf(type);
    if (shape.kind !== "struct") return [];
    const { fields } = this.layouts.layoutOf(shape.name, shape.definition);
    const countIn = (struct: NativePointer, name: string) => {
      const field = fields.find((other) => other.name === name)!;
      return this.countAt(struct.add(field.offset), field.type);
    };
    return fields.map(({ name, type: fieldType, offset, settings: { offset: _, ...settings } }) => {
      const read = this.readerOf(fieldType);
      return {
        name,
        type: fieldType,
        settings: { [shape.origin]: settings },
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

  readerOf(type: string): (address: NativePointer) => NativePointer {
    const { kind } = this.types.shapeOf(type);
    if (kind === "array" || kind === "struct") return (address) => address;
    if (kind === "pointer" || kind === "object") return (address) => address.readPointer();
    const size = this.layouts.sizeOf(type) ?? 4;
    return (address) => readBits(address, size);
  }

  // As readerOf(), for memory that may not be initialized or that points to a freed object, of which only the address is read.
  safeReaderOf(type: string): (address: NativePointer) => NativePointer | Placeholder {
    const read = this.readerOf(type);
    if (this.types.shapeOf(type).kind !== "object") return read;
    const { objects } = this.types.registry;
    return (address) => {
      const value = read(address);
      return !value.isNull() && objects?.isObject?.(value, type) === false ? new Placeholder(value.toString()) : value;
    };
  }

  // The number in a field of a struct, or the one that the field points to.
  private countAt(address: NativePointer, type: string): unknown {
    const shape = this.types.shapeOf(type);
    const value = this.readerOf(type)(address);
    if (shape.kind === "value") return numberInRegister(value, shape.type);
    return shape.kind === "pointer" && shape.pointee !== undefined && !value.isNull() ? this.countAt(value, shape.pointee) : null;
  }
}
