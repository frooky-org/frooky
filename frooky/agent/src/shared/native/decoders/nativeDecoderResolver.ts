import { BaseDecoderResolver, OBJECT_LIMITS } from "../../decoders/baseDecoderResolver";
import type { ConstantSet, SystemConstants } from "../../decoders/constantNames";
import type { Decodable } from "../../decoders/decodable";
import type { Member, TypeEntry, ValueSettings } from "../../decoders/decoderTypes";
import { Placeholder } from "../../decoders/decoderTypes";
import { StructLayouts } from "../nativeStructs";
import { CTypes, typeParts } from "../nativeTypes";
import { NATIVE_DECODERS } from "./nativeDecoders";
import { decoderOfMemory, ruleFor } from "./nativeDecodingRules";
import { numberInRegister, readBits } from "./helpers/nativeMemory";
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

  isNull(value: NativePointer): boolean {
    return value.isNull();
  }

  override canBeNull(type: string): boolean {
    return ["pointer", "array", "struct", "object"].includes(this.types.shapeOf(type).kind);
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

  override runsAppCode(type: string, declaredBy: string): boolean {
    return this.objects?.runsAppCode?.(type, declaredBy) === true;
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
