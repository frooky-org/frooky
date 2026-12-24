import { BaseDecoderResolver, OBJECT_LIMITS } from "../../decoders/baseDecoderResolver";
import type { ConstantSet, SystemConstants } from "../../decoders/constantNames";
import type { Decodable } from "../../decoders/decodable";
import { decoderName } from "../../decoders/decoderChoice";
import type { Decode, DecoderContext, Member, TypeEntry, ValueSettings } from "../../decoders/decoderTypes";
import { Placeholder } from "../../decoders/decoderTypes";
import type { DecoderArgValues } from "../../decoders/decoderArgs";
import { StructLayouts } from "../nativeStructs";
import { CTypes, typeParts } from "../nativeTypes";
import { NATIVE_DECODERS } from "./nativeDecoders";
import type { NativeTypeEntry } from "./nativeDecodingRules";
import { decoderOfMemory, ruleFor } from "./nativeDecodingRules";
import { numberInRegister, readBits } from "./nativeMemory";
import type { NativeObjects, NativeRegistry } from "./nativeRegistry";

// A number is the bits of its register, and a struct or an array its address.
export class NativeDecoderResolver extends BaseDecoderResolver<NativePointer> {
  override readonly decoders = NATIVE_DECODERS;
  readonly layouts: StructLayouts;
  readonly objects?: NativeObjects;

  constructor(
    decodable: Decodable,
    registry: NativeRegistry,
    readonly types: CTypes = new CTypes(registry, decodable.types),
  ) {
    super(decodable);
    this.layouts = new StructLayouts(types);
    this.objects = types.registry.objects;
  }

  protected copyWith(decodable: Decodable): NativeDecoderResolver {
    return new NativeDecoderResolver(decodable, this.types.registry, this.types);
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

  override shownType(type: string): string {
    return this.objects?.shownType?.(type) ?? type;
  }

  override isNamedBy(declared: string, type: string): boolean {
    return this.types.shapeOf(declared).kind === "object" && this.objects?.isNamedBy?.(this.types.resolve(declared), type) === true;
  }

  // A struct without known fields, e.g. `struct sockaddr`, is only decoded through the pointer to it.
  override nameInHookFile(type: string): string {
    const { name, declarator } = typeParts(type);
    return declarator === "*" && this.types.shapeOf(name).kind === "unknown" ? name : type;
  }

  // E.g. `struct sockaddr *` with fields. The decoder that frooky has for it needs a `slice` that counts bytes, not structs.
  override isRedefined(type: string): boolean {
    const { definitions, registry } = this.types;
    const { name, declarator } = typeParts(this.types.resolve(type));
    const known = registry.types[name];
    return declarator === "*" && Object.hasOwn(definitions, name) && typeof known === "object" && "decoder" in known;
  }

  settingsOf(type: string): TypeEntry<NativePointer> | undefined {
    const { definitions, registry } = this.types;
    const { name, declarator } = typeParts(type);
    // The decoder for a pointer to a struct, e.g. `struct sockaddr *`. A struct of the hook file wins.
    const known = declarator === "*" && !Object.hasOwn(definitions, name) ? registry.types[name] : undefined;
    return typeof known === "object" && "decoder" in known ? known : registry.objects?.settingsOf?.(type);
  }

  ruleFor(type: string, settings: ValueSettings): TypeEntry<NativePointer> {
    return ruleFor(this, type, settings);
  }

  fields(type: string): Member<NativePointer>[] {
    const shape = this.types.shapeOf(type);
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

  // A struct only has the fields that are declared, so `maxDepth` is enough.
  override objectLimits(type: string): { fields: number; levels: number } {
    return this.types.shapeOf(type).kind === "object" ? OBJECT_LIMITS : { fields: Infinity, levels: Infinity };
  }

  override systemConstants(name: string): ConstantSet {
    const { constants } = this.types.registry;
    if (!constants) {
      throw new Error(`'${name}' has values for Android and iOS on arm64 and x86_64, but this process is ${Process.platform} ${Process.arch}`);
    }
    if (!Object.hasOwn(constants.presets, name)) throw new Error(`frooky doesn't know the constants '${name}'`);
    return constants.presets[name as keyof SystemConstants["presets"]];
  }

  // Of the memory that a pointer points to, or of a copy of the bytes that an object holds, e.g. an NSData.
  override decoderAs(type: string, { entry, settings }: DecoderContext<NativePointer>): Decode<NativePointer> | undefined {
    const { bytes, memory } = entry as NativeTypeEntry;
    if (!bytes) return undefined;
    const { kind } = this.types.shapeOf(type);
    // E.g. `struct sockaddr`, whose decoder takes a pointer to it and the number of bytes.
    const hasNoSize = kind === "unknown";
    const typeAtAddress = hasNoSize ? `${type} *` : type;
    if (kind === "object" || (hasNoSize && !this.settingsOf(typeAtAddress))) throw new Error(`frooky can't read a '${type}' from memory`);
    if (this.typeNames(type).some((name) => decoderName(this.typeInHookFile(name)?.decoder) === "as")) {
      throw new Error(`'types' shows a '${type}' as another type again`);
    }
    const size = this.layouts.sizeOf(type);
    const read = hasNoSize ? (address: NativePointer) => address : this.memoryReader(type);
    const { slice: _, ...limits } = settings;
    const decode = this.decoderOf(typeAtAddress, {}, limits);
    const copyOf = (value: NativePointer, slice: DecoderArgValues | undefined) => {
      const [copied] = bytes(value, size ?? settings.maxLength, slice);
      const start = Memory.alloc(copied.length + 1);
      start.writeByteArray(Array.from(copied));
      return { start, byteLength: copied.length };
    };
    return (value, slice) => {
      const { start, byteLength } = (memory ?? copyOf)(value, slice);
      if (size !== undefined && byteLength !== undefined && byteLength < size) throw new Error(`it has ${byteLength} bytes, and a '${type}' ${size}`);
      return decode(read(start), hasNoSize && byteLength !== undefined ? { length: byteLength } : undefined);
    };
  }

  override isSliceable(type: string): boolean {
    const shape = this.types.shapeOf(type);
    if (shape.kind === "object") return this.objects?.isSliceable?.(this.types.resolve(type)) === true;
    return shape.kind === "array" || (shape.kind === "pointer" && shape.pointee !== undefined);
  }

  override endsAtTerminator(type: string, decoder: string | undefined): boolean {
    if (decoder !== undefined) return decoder === "string" || decoder === "utf16";
    const shape = this.types.shapeOf(type);
    return shape.kind === "pointer" && shape.pointee !== undefined && decoderOfMemory(this, shape.pointee, true) === "string";
  }

  memoryReader(type: string): (address: NativePointer) => NativePointer {
    const { kind } = this.types.shapeOf(type);
    if (kind === "array" || kind === "struct") return (address) => address;
    if (kind === "pointer" || kind === "object") return (address) => address.readPointer();
    const size = this.layouts.sizeOf(type) ?? 4;
    return (address) => readBits(address, size);
  }

  // As memoryReader(), for memory that may not be initialized or that points to a freed object, of which only the address is shown.
  safeMemoryReader(type: string): (address: NativePointer) => NativePointer | Placeholder {
    const read = this.memoryReader(type);
    if (this.types.shapeOf(type).kind !== "object") return read;
    return (address) => {
      const value = read(address);
      return !value.isNull() && this.objects?.isObject?.(value, type) === false ? new Placeholder(value.toString()) : value;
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
