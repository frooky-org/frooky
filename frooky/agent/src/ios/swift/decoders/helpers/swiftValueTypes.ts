import type { TypeExpr } from "frida-swift-bridge/abi";
import {
  ClassMetadata,
  enumerateFields,
  enumerateInstanceFields,
  existentialRepresentation,
  fieldTypeIn,
  Metadata,
  MetadataKind,
  resolveFieldType,
} from "frida-swift-bridge/abi";
import { cached, cachedByObject } from "../../../../shared/cache";
import { withClassOfHiddenFields } from "../../../../shared/decoders/framework/memberChoice";
import { nameOfClass } from "../../../objc/decoders/helpers/objcClassInfo";
import { fieldsOfSwiftClass, resolveSwiftType, weakValueAt } from "../../swiftBridgeWorkarounds";
import { GENERIC_PARAMETER, parseSwiftType, withoutOptionalLayers } from "../../swiftTypeNames";
import { valueAt } from "./swiftMemoryReaders";
import { metadataNamed, nameOfType } from "./swiftMetadata";

// Demangled symbols leave only generic parameters and `Any` without a module.
export function qualifySwiftType(type: string): string {
  const trimmed = type.trim();
  return /^[A-Za-z_]\w*$/.test(trimmed) && trimmed !== "Any" && !GENERIC_PARAMETER.test(trimmed) ? `Swift.${trimmed}` : trimmed;
}

// `[T]` and `[K : V]` as the names of their types, which is how the runtime names them.
function withoutCollectionSugar(type: TypeExpr): string {
  if (type.kind !== "nominal" || !type.text.startsWith("[")) return qualifySwiftType(type.text);
  return `${type.name}<${type.args.map(withoutCollectionSugar).join(", ")}>`;
}

// Without Optional, as a value is one of what an Optional wraps.
export const baseTypeOf = cached((typeName) => {
  const type = parseSwiftType(typeName);
  return type ? withoutCollectionSugar(withoutOptionalLayers(type)) : qualifySwiftType(typeName);
});

export const tupleElementsOf = cached((typeName) => {
  const type = parseSwiftType(typeName);
  if (type?.kind !== "tuple") return undefined;
  return type.elements.map(({ label, type: element }) => ({ ...(label && { label }), type: qualifySwiftType(element.text) }));
});

export const isFunctionType = (typeName: string): boolean => parseSwiftType(typeName)?.kind === "function";

// Of a type that is passed as a value, e.g. the `[Int].self` of `decode([Int].self, from: data)`.
export const isMetatype = (typeName: string): boolean => parseSwiftType(typeName)?.kind === "metatype";

const resolvedMetadata = cached((typeName) => (GENERIC_PARAMETER.test(typeName.split(".")[0]) ? null : resolveSwiftType(typeName)));

// Undefined for a type of a library that isn't loaded.
export const metadataOfType = (typeName: string): Metadata | undefined => metadataNamed(typeName) ?? resolvedMetadata(typeName) ?? undefined;

// A library that has loaded since can have them. For when hooks are installed, as it takes milliseconds to look for one.
export const forgetMissingTypes = (): void => resolvedMetadata.clear((metadata) => metadata === null);

// What is known about a type is kept with its metadata, and nothing about one that is missing, as it can load later.
function ofLoadedType<T>(create: (metadata: Metadata) => T, ofMissing: T): (typeName: string) => T {
  const known = cachedByObject(create);
  return (typeName) => {
    const metadata = metadataOfType(typeName);
    return metadata ? known(metadata) : ofMissing;
  };
}

const isObjcClass = ofLoadedType(({ kind }) => kind === MetadataKind.ObjCClassWrapper || kind === MetadataKind.Class, false);

export const isObjcClassName = (typeName: string): boolean => typeName.startsWith("__C.") && isObjcClass(typeName);

// Whether the values of a type are objects: those of a class, or of a protocol for classes.
export const isClassType = ofLoadedType(
  (metadata) =>
    metadata.kind === MetadataKind.Class || (metadata.kind === MetadataKind.Existential && existentialRepresentation(metadata) === "class"),
  false,
);

function classChainOf(metadata: Metadata): ClassMetadata[] {
  const chain: ClassMetadata[] = [];
  for (let cls: ClassMetadata | null = new ClassMetadata(metadata.handle); cls !== null; cls = cls.superclass) chain.push(cls);
  return chain;
}

// The class and its superclasses, the nearest first. The last ones can be classes of Objective-C.
export const classNamesOf = (metadata: Metadata): string[] =>
  classChainOf(metadata).map((cls) => (cls.isTypeMetadata ? nameOfType(new Metadata(cls.handle)) : nameOfClass(cls.handle)));

export interface StoredField {
  name: string;
  hiddenName?: string;
  type: string;
  // From the address of the struct or the class instance.
  readAt: (address: NativePointer) => unknown;
  // The Swift runtime doesn't find its type.
  isUndecodable?: boolean;
  // Whether it can point to an object that is freed, as `unowned(unsafe)`, e.g. in `Unmanaged<T>`.
  canDangle: boolean;
}

const UNKNOWN_TYPE = "Any";

function structFieldsOf(metadata: Metadata): StoredField[] {
  return [...enumerateInstanceFields(metadata, NULL)].map(({ name, type, address: offset, storage }) => ({
    name,
    type: type ? nameOfType(type) : UNKNOWN_TYPE,
    canDangle: storage === "unmanaged",
    isUndecodable: !type,
    readAt: (address) => {
      if (!type) return null;
      return (storage === "weak" ? weakValueAt : valueAt)(type, address.add(offset.toInt32()));
    },
  }));
}

function classFieldsOf(metadata: Metadata): StoredField[] {
  const classes = classChainOf(metadata)
    .filter((cls) => cls.isTypeMetadata)
    .map((cls): [string, StoredField[]] => {
      const { description } = cls;
      const genericArguments = description.isGeneric ? cls.genericArguments : null;
      const fields = fieldsOfSwiftClass(cls).map(({ field, offset }): StoredField => {
        const { name } = field;
        const type = resolveFieldType(field, description, genericArguments);
        return {
          name,
          type: type ? nameOfType(type) : UNKNOWN_TYPE,
          canDangle: field.referenceStorage === "unmanaged",
          isUndecodable: !type,
          readAt: (address) => {
            if (!type) return null;
            return (field.referenceStorage === "weak" ? weakValueAt : valueAt)(type, address.add(offset));
          },
        };
      });
      return [nameOfType(new Metadata(cls.handle)), fields];
    });
  return withClassOfHiddenFields(classes).reverse().flat();
}

// Of a class that the Objective-C runtime gives, which can also be one of Objective-C, with superclasses of Swift or without.
export const storedFieldsOfClass = (objcClass: NativePointer): StoredField[] => classFieldsOf(new Metadata(objcClass));

// Those of a class have the fields of its superclasses first.
export const storedFieldsOf = ofLoadedType<StoredField[]>((metadata) => {
  if (metadata.kind === MetadataKind.Struct) return structFieldsOf(metadata);
  return metadata.kind === MetadataKind.Class ? classFieldsOf(metadata) : [];
}, []);

// The type of the payload of each case that has one.
export const payloadTypesOf = ofLoadedType<ReadonlyMap<string, string>>((metadata) => {
  if (metadata.kind !== MetadataKind.Enum) return new Map();
  return new Map(
    [...enumerateFields(metadata.description)].flatMap((field) => {
      const payload = field.mangledTypeName === null ? null : fieldTypeIn(metadata, field);
      return payload ? [[field.name, nameOfType(payload)] as const] : [];
    }),
  );
}, new Map());
