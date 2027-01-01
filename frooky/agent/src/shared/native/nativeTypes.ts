import { cached, cachedByObject } from "../cache";
import type { CountIn } from "../decoders/framework/decoderChain";
import type { SettingsOrigin } from "../decoders/framework/decoderTypes";
import type { InputTypeDefinitions } from "../input/inputStructTypes";
import type { FridaFundamentalType } from "./decoders/helpers/nativeFridaType";
import { basicType } from "./decoders/helpers/nativeFridaType";
import type { NativeRegistry } from "./decoders/framework/nativeRegistry";
import type { KnownStruct, StructDefinition } from "./nativeStructs";

export type TypeShape =
  | { kind: "value"; type: FridaFundamentalType }
  | { kind: "object" }
  | { kind: "pointer"; pointee?: string }
  | { kind: "array"; element: string; count: number }
  // The type encoding of an Objective-C method has no names of the fields.
  | { kind: "struct"; name: string; definition: StructDefinition; origin: SettingsOrigin; isNameless?: boolean }
  | { kind: "unknown" };

const QUALIFIERS = /\b(const|volatile|restrict|__restrict|nullable|nonnull|_Nullable|_Nonnull|__nullable|__nonnull)\b/g;

// The generics of an Objective-C or C++ class can have stars too, e.g. `NSArray<NSString *> *`.
const NAME = /^[^*&[(<]*(?:<.*>)?/;

// Splits `const GLfloat *` into the name `GLfloat` and the declarator `*`. A reference of C++ is a pointer.
export const typeParts = cached((type): Readonly<{ name: string; declarator: string }> => {
  const unqualified = type.replace(QUALIFIERS, " ").replace(/\s+/g, " ").trim();
  const [name] = NAME.exec(unqualified)!;
  return { name: name.trim(), declarator: unqualified.slice(name.length).replace(/\s/g, "").replace(/&+/g, "*") };
});

const joinType = (name: string, declarator: string): string => (declarator.startsWith("*") ? `${name} ${declarator}` : name + declarator);

// The type a value is read and decoded as, without qualifiers.
export function cTypeOf({ type, cType }: { type: string; cType?: string }): string {
  const { name, declarator } = typeParts(cType ?? type);
  return joinType(name, declarator);
}

function shapeOfDeclarator(name: string, declarator: string): TypeShape {
  const parts = /^(\**)(?:\[(\d*)\])?((?:\[\d+\])*)$/.exec(declarator);
  if (!parts) return { kind: "pointer" }; // E.g. a pointer to a function.
  const [, stars, count, innerArrays] = parts;
  if (count === undefined) return { kind: "pointer", pointee: joinType(name, stars.slice(1)) };
  const element = joinType(name, stars + innerArrays);
  return count === "" ? { kind: "pointer", pointee: element } : { kind: "array", element, count: Number(count) };
}

const NO_COUNTS = new Set<FridaFundamentalType>(["void", "bool", "float", "double"]);

export class CTypes {
  private readonly names = new Map<string, readonly string[]>();
  private readonly shapes = new Map<string, TypeShape>();

  constructor(
    readonly registry: NativeRegistry,
    // Of the hook file.
    readonly definitions: Readonly<InputTypeDefinitions> = {},
  ) {}

  // The type, then what it stands for, step by step: `GLenum *` and `unsigned int *`.
  namesOf(type: string): readonly string[] {
    let names = this.names.get(type);
    if (!names) this.names.set(type, (names = this.findNames(type)));
    return names;
  }

  private findNames(type: string): string[] {
    const names: string[] = [];
    const defined = new Set<string>();
    let { name, declarator } = typeParts(type);
    for (;;) {
      names.push(joinType(name, declarator));
      const definition = this.definitionOf(name);
      if (typeof definition !== "string" || defined.has(name)) return names;
      defined.add(name);
      const next = typeParts(definition);
      name = next.name;
      declarator = next.declarator + declarator;
    }
  }

  resolve(type: string): string {
    return this.namesOf(type).at(-1)!;
  }

  shapeOf(type: string): TypeShape {
    let shape = this.shapes.get(type);
    if (!shape) this.shapes.set(type, (shape = this.findShape(type)));
    return shape;
  }

  // How a value says the number of elements for a `slice`: as an integer, or behind a pointer to one. A `char *` is a text.
  countIn(type: string): CountIn | undefined {
    const shape = this.shapeOf(type);
    if (shape.kind === "value") return NO_COUNTS.has(shape.type) ? undefined : "value";
    if (shape.kind !== "pointer" || shape.pointee === undefined) return undefined;
    const pointee = this.shapeOf(shape.pointee);
    const isText = pointee.kind === "value" && ["char", "uchar"].includes(pointee.type);
    return !isText && this.countIn(shape.pointee) ? "pointee" : undefined;
  }

  // A name of the hook file wins over one of the registry.
  private definitionOf(name: string): string | KnownStruct | undefined {
    const { definitions, registry } = this;
    for (const types of [definitions, registry.types]) if (Object.hasOwn(types, name)) return types[name];
    return registry.enumType?.(name);
  }

  protected findShape(type: string): TypeShape {
    if (this.registry.objects?.isType(this.resolve(type))) return { kind: "object" };
    const { name, declarator } = typeParts(type);
    if (declarator !== "") return shapeOfDeclarator(name, declarator);
    const definition = this.definitionOf(name);
    if (typeof definition === "string") return this.standsForItself(name) ? { kind: "unknown" } : this.shapeOf(definition);
    if (definition !== undefined) {
      const origin = Object.hasOwn(this.definitions, name) ? "hookFile" : "registry";
      return "fields" in definition ? { kind: "struct", name, definition, origin } : { kind: "unknown" };
    }
    const basic = basicType(name);
    return basic ? { kind: "value", type: basic } : { kind: "unknown" };
  }

  // E.g. `A: B` and `B: A`.
  private standsForItself(name: string): boolean {
    return typeof this.definitionOf(typeParts(this.resolve(name)).name) === "string";
  }
}

const NO_DEFINITIONS: Readonly<InputTypeDefinitions> = {};

// All hooks of a hook file share one, as it remembers what each type is, and all values that need nothing from its `types`.
const typesOf = cachedByObject((registry: NativeRegistry) =>
  cachedByObject((definitions: Readonly<InputTypeDefinitions>) => new CTypes(registry, definitions)),
);

export const cTypesOf = (registry: NativeRegistry, definitions = NO_DEFINITIONS): CTypes =>
  typesOf(registry)(Object.keys(definitions).length > 0 ? definitions : NO_DEFINITIONS);
