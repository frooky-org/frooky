import { BaseDecoderResolver, OBJECT_LIMITS } from "../../../decoders/framework/baseDecoderResolver";
import type { ConstantSet, SystemConstants } from "../../../decoders/framework/constantNames";
import type { Decodable } from "../../../decoders/framework/decodable";
import type { CountIn } from "../../../decoders/framework/decoderChain";
import { withDecoders } from "../../../decoders/framework/decoderChoice";
import type { DecoderClasses, SettingsByType, TypeRule, ValueSettings } from "../../../decoders/framework/decoderTypes";
import type { CTypes } from "../../nativeTypes";
import { cTypesOf, typeParts } from "../../nativeTypes";
import { NATIVE_DECODERS } from "./decoders.generated";
import { CMemory } from "../helpers/cMemory";
import { decoderOfMemory, ruleFor } from "./nativeDecodingRules";
import type { NativeObjects, NativeRegistry } from "./nativeRegistry";
import { NativeValueConverter } from "./nativeValueConverter";

const EMPTY: DecoderClasses = {};
const decodersByPlatform = new WeakMap<DecoderClasses, { all: DecoderClasses; byType: SettingsByType }>();

// Those of every platform and those of this one, and the types that they name.
function decodersOf({ decoders = EMPTY }: NativeRegistry) {
  let known = decodersByPlatform.get(decoders);
  if (!known) {
    const all = { ...NATIVE_DECODERS, ...decoders };
    decodersByPlatform.set(decoders, (known = { all, byType: withDecoders({}, all) }));
  }
  return known;
}

// Whether a decoder with code is for a type of this name.
export const hasDecoder = (registry: NativeRegistry, name: string): boolean => Object.hasOwn(decodersOf(registry).byType, name);

export class NativeDecoderResolver extends BaseDecoderResolver<NativePointer> {
  protected override readonly decoders: DecoderClasses;
  protected readonly memory: CMemory;
  private readonly objects?: NativeObjects;

  constructor(
    decodable: Decodable,
    registry: NativeRegistry,
    readonly types: CTypes = cTypesOf(registry, decodable.types),
  ) {
    super(decodable);
    this.decoders = decodersOf(types.registry).all;
    this.memory = new CMemory(types);
    this.objects = types.registry.objects;
  }

  protected copyWith(decodable: Decodable): NativeDecoderResolver {
    return new NativeDecoderResolver(decodable, this.types.registry, this.types);
  }

  protected override get registry(): object {
    return this.types.registry;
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

  typeNames(type: string, declared?: string): readonly string[] {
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

  settingsOf(type: string): ValueSettings | undefined {
    const { definitions, registry } = this.types;
    const { name, declarator } = typeParts(type);
    // A struct of the hook file wins.
    if (Object.hasOwn(definitions, name)) return registry.objects?.settingsOf?.(type);
    const { byType } = decodersOf(registry);
    // A decoder for a struct is for the pointer to it, and one for a name such as `mode_t` for the value.
    if (["", "*"].includes(declarator) && Object.hasOwn(byType, name)) return byType[name];
    const known = declarator === "*" ? registry.types[name] : undefined;
    return typeof known === "object" && "decoder" in known ? known : registry.objects?.settingsOf?.(type);
  }

  override runsAppCode(type: string, declaredBy: string): boolean {
    return this.objects?.runsAppCode?.(type, declaredBy) === true;
  }

  protected ruleFor(type: string, settings: ValueSettings): TypeRule<NativePointer> {
    return ruleFor(this.memory, type, settings);
  }

  converterOf(type: string, settings: ValueSettings, declared?: string): NativeValueConverter {
    return new NativeValueConverter(type, this.typeNames(type, declared), this.memory, settings);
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

  override countIn(type: string): CountIn | undefined {
    return this.runtimeType(type) ? "value" : this.types.countIn(type);
  }

  override endsAtTerminator(type: string, decoder: string | undefined): boolean {
    if (decoder !== undefined) return decoder === "string" || decoder === "utf16";
    const shape = this.types.shapeOf(type);
    return shape.kind === "pointer" && shape.pointee !== undefined && decoderOfMemory(this.memory, shape.pointee, true) === "string";
  }
}
