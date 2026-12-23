import type { NativeArgSlot } from "../../shared/gum/nativeFloatArgs";
import { planArgSlots } from "../../shared/gum/nativeFloatArgs";
import type { InputStructField, InputTypeDefinitions } from "../../shared/inputParsing/inputStructTypes";
import type { NativeRegistry } from "../../shared/native/decoders/nativeRegistry";
import type { TypeShape } from "../../shared/native/nativeTypes";
import { CTypes } from "../../shared/native/nativeTypes";
import { CORE_FOUNDATION_TYPE, coreFoundation } from "../native/decoders/coreFoundation";
import { IOS_NATIVE_REGISTRY } from "../native/decoders/iosNativeRegistry";
import { cached } from "../../shared/utils";
import type { FieldLayout } from "../../shared/native/nativeStructs";
import type { Member } from "../../shared/decoders/valueReader";
import type { ObjcField } from "./decoders/objcFields";
import { fieldsOfClass } from "./decoders/objcFields";
import type { ObjcMethod } from "./decoders/objcMethods";
import { methodOfClass, propertiesOfClass } from "./decoders/objcMethods";
import { classOfType, objcObjects } from "./decoders/objcObjects";
import type { StructLayout, ValueLayout } from "./objcTypeEncoding";
import { layoutFromEncoding } from "./objcTypeEncoding";

export type ObjcValueKind =
  | { kind: "object" | "objectPointer" | "class" | "selector" | "block" | "unsupported" }
  | { kind: "c"; cType: string; floatType?: "float" | "double" };

const C_TYPES = new CTypes(IOS_NATIVE_REGISTRY);

export function normalizeObjcType(type: string): string {
  return type
    .replace(/\b(const|__strong|__weak|__unsafe_unretained|__autoreleasing|_Nullable|_Nonnull|__nullable|__nonnull|nullable|nonnull)\b/g, "")
    .replace(/\s*<\s*/g, "<")
    .replace(/\s*>/g, ">")
    .replace(/\s*\*[\s*]*/g, (stars) => ` ${stars.replace(/\s/g, "")}`)
    .replace(/\s+/g, " ")
    .trim();
}

// Undefined for the name of a class.
function cTypeOf(base: string, stars: string, cTypes: CTypes): string | undefined {
  if (cTypes.shapeOf(base).kind === "unknown" && !/^(struct|union|enum) /.test(base)) return undefined;
  const cType = cTypes.resolve(base);
  return stars ? `${cType} ${stars}` : cType;
}

export function objcValueKind(type: string, cTypes: CTypes = C_TYPES): ObjcValueKind {
  const normalized = normalizeObjcType(type);
  if (normalized === "Class") return { kind: "class" };
  if (normalized === "SEL") return { kind: "selector" };
  if (normalized === "block" || normalized.includes("(^")) return { kind: "block" };
  if (/^(struct|union) [^*]*$/.test(normalized) || ["array", "bitfield", "unknown"].includes(normalized)) return { kind: "unsupported" };

  const [, base, stars = ""] = /^(.*?)(?: (\*+))?$/.exec(normalized)!;
  const isAnyObject = base === "id" || base === "instancetype" || base.startsWith("id<");
  const cType = isAnyObject ? undefined : cTypeOf(base, stars, cTypes);
  if (cType !== undefined) {
    const floatType = cType === "float" || cType === "double" ? cType : undefined;
    return floatType ? { kind: "c", cType, floatType } : { kind: "c", cType };
  }

  if (isAnyObject || /^[A-Za-z_]\w*(<.*>)?$/.test(base)) {
    const depth = stars.length + (isAnyObject ? 1 : 0);
    if (depth === 1) return { kind: "object" };
    if (depth === 2) return { kind: "objectPointer" };
  }
  // E.g. an enum of the app, which is shown as its raw value.
  return { kind: "c", cType: normalized };
}

// The C type whose size an argument has.
function argCType(type: string): string {
  const valueKind = objcValueKind(type);
  return valueKind.kind === "c" ? valueKind.cType : "void *";
}

// Where the arguments of a method are, without `self` and `_cmd`, which take the first two registers.
export function planMethodArgSlots(encodedArgTypes: readonly string[]): NativeArgSlot[] {
  return planArgSlots(["void *", "void *", ...encodedArgTypes.map(argCType)].map((type) => ({ type }))).slice(2);
}

export function argSlotType(type: string, cTypes?: CTypes): string {
  const valueKind = objcValueKind(type, cTypes);
  return valueKind.kind === "c" && valueKind.floatType ? valueKind.floatType : "void *";
}

const ivarsOf = (type: string): ObjcField[] => {
  const objcClass = classOfType(type);
  return objcClass ? fieldsOfClass(objcClass) : [];
};

const isCoreFoundation = (type: string): boolean => CORE_FOUNDATION_TYPE.test(type);

const OBJC_HOOK_REGISTRY: NativeRegistry = {
  ...IOS_NATIVE_REGISTRY,
  objects: {
    ...objcObjects,
    isType: (type) => objcObjects.isType(type) || isCoreFoundation(type),
    classNamedBy: (declared) => (isCoreFoundation(declared) ? coreFoundation : objcObjects).classNamedBy!(declared),
  },
};

// The types in an Objective-C hook: those of C, objects by the name of their class, and the structs that the method takes or
// returns by value, of which its type encoding has the layout.
export class ObjcTypes extends CTypes {
  readonly cTypes: CTypes;
  private readonly encodedStructs = new Map<string, TypeShape>();
  private namelessStructs = 0;

  constructor(
    definitions?: InputTypeDefinitions,
    byValue?: { type: string; layout: StructLayout },
    private readonly swiftFieldsOf: (objcClass: NativePointer) => Member<NativePointer>[] = () => [],
  ) {
    super(OBJC_HOOK_REGISTRY, definitions);
    this.cTypes = new CTypes(IOS_NATIVE_REGISTRY, definitions);
    if (byValue) this.addStruct(byValue.type, byValue.layout);
  }

  protected override findShape(type: string): TypeShape {
    switch (objcValueKind(type, this.cTypes).kind) {
      case "object":
      case "class":
      case "selector":
        return { kind: "object" };
      case "objectPointer":
        return { kind: "pointer", pointee: "id" };
      case "block":
        return { kind: "pointer" };
      default: {
        const shape = super.findShape(type);
        return shape.kind === "struct" ? shape : (this.encodedStructs.get(type) ?? shape);
      }
    }
  }

  // Without a union, a bit field, a C++ class and what only Swift knows the type of, see foreignFieldsOfObject().
  override readonly fieldsOfObject = cached((type) =>
    ivarsOf(type).flatMap(({ name, encoding, offset }): FieldLayout[] => {
      const fieldType = this.typeOfField(encoding);
      return fieldType === undefined ? [] : [{ name, type: fieldType, offset, settings: {} }];
    }),
  );

  override readonly foreignFieldsOfObject = cached((type) => {
    const objcClass = classOfType(type);
    return objcClass ? this.swiftFieldsOf(objcClass) : [];
  });

  override readonly methodsOfObject = cached((type) => {
    const objcClass = classOfType(type);
    return objcClass ? propertiesOfClass(objcClass).flatMap((method) => this.memberOf(method) ?? []) : [];
  });

  override methodOfObject(type: string, name: string): Member<NativePointer> | undefined {
    const objcClass = classOfType(type);
    const method = objcClass && methodOfClass(objcClass, name);
    return method && this.memberOf(method);
  }

  private memberOf({ name, encoding, call }: ObjcMethod): Member<NativePointer> | undefined {
    const type = this.typeOfField(encoding);
    return type === undefined ? undefined : { name, type, read: call };
  }

  private typeOfField(encoding: string): string | undefined {
    const [, coreFoundationName] = /^\^\{__((?:CF|Sec)\w+)=.*\}$/.exec(encoding) ?? [];
    if (coreFoundationName !== undefined) return `${coreFoundationName}Ref`;
    // In a struct, the encoding can have qualifiers.
    const layout = layoutFromEncoding(`{field=${encoding}}`);
    return layout?.kind === "struct" ? this.typeOf(layout.fields[0].layout) : undefined;
  }

  private addStruct(type: string, { size, fields }: StructLayout): void {
    const definition = {
      size,
      fields: fields.map(({ name, offset, layout }, i): InputStructField => [this.typeOf(layout), name ?? String(i), { offset }]),
    };
    const isNameless = fields.some(({ name }) => name === undefined);
    this.encodedStructs.set(type, { kind: "struct", name: type, definition, author: "registry", isNameless });
  }

  private typeOf(layout: ValueLayout): string {
    if (layout.kind === "scalar") return layout.type;
    if (layout.kind === "array") return `${this.typeOf(layout.element)}[${layout.count}]`;
    // Several structs without a name can be in one, all as `struct ?`.
    const type = layout.name === "?" ? `struct ?${this.namelessStructs++}` : `struct ${layout.name}`;
    this.addStruct(type, layout);
    return type;
  }
}
