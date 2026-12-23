import ObjC from "frida-objc-bridge";
import type { TypeExpr } from "frida-swift-bridge/abi";
import {
  ClassMetadata,
  enumerateFields,
  enumerateInstanceFields,
  existentialRepresentation,
  fieldTypeIn,
  Metadata,
  MetadataKind,
  readValue,
  resolveFieldType,
} from "frida-swift-bridge/abi";
import { nameOfClass } from "../../objc/decoders/objcClassInfo";
import { fieldsOfSwiftClass, resolveSwiftType } from "../swiftBridgeWorkarounds";
import { GENERIC_PARAMETER, parseSwiftType, withoutOptionalLayers } from "../swiftTypeNames";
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

// A hook decodes values of the same few types again and again.
export function cachedByType<T>(create: (typeName: string) => T): (typeName: string) => T {
  const results = new Map<string, T>();
  return (typeName) => {
    if (!results.has(typeName)) results.set(typeName, create(typeName));
    return results.get(typeName)!;
  };
}

// Without Optional, as a value is one of what an Optional wraps.
export const baseTypeOf = cachedByType((typeName) => {
  const type = parseSwiftType(typeName);
  return type ? withoutCollectionSugar(withoutOptionalLayers(type)) : qualifySwiftType(typeName);
});

export const tupleElementsOf = cachedByType((typeName) => {
  const type = parseSwiftType(typeName);
  if (type?.kind !== "tuple") return undefined;
  return type.elements.map(({ label, type: element }) => ({ ...(label && { label }), type: qualifySwiftType(element.text) }));
});

export const isFunctionType = (typeName: string): boolean => parseSwiftType(typeName)?.kind === "function";

export const isObjcClassName = cachedByType((typeName) => typeName.startsWith("__C.") && ObjC.available && typeName.slice(4) in ObjC.classes);

const resolvedMetadata = cachedByType((typeName) => (GENERIC_PARAMETER.test(typeName.split(".")[0]) ? null : resolveSwiftType(typeName)));

export const metadataOfType = (typeName: string): Metadata | undefined => metadataNamed(typeName) ?? resolvedMetadata(typeName) ?? undefined;

// Whether the values of a type are objects: those of a class, or of a protocol for classes.
export const isClassType = cachedByType((typeName) => {
  const metadata = metadataOfType(typeName);
  return (
    metadata !== undefined &&
    (metadata.kind === MetadataKind.Class || (metadata.kind === MetadataKind.Existential && existentialRepresentation(metadata) === "class"))
  );
});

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
  type: string;
  // From the address of the struct or the class instance.
  readAt: (address: NativePointer) => unknown;
  // Whether it can point to an object that is freed, as `unowned(unsafe)`, e.g. in `Unmanaged<T>`.
  canDangle: boolean;
}

const UNKNOWN_TYPE = "Any";

// A weak reference isn't the address of its object.
function weakValueAt(type: Metadata, address: NativePointer): unknown {
  const [load, release] = [
    new NativeFunction(Module.getGlobalExportByName("swift_unknownObjectWeakLoadStrong"), "pointer", ["pointer"]),
    new NativeFunction(Module.getGlobalExportByName("swift_unknownObjectRelease"), "void", ["pointer"]),
  ];
  const object = load(address);
  try {
    return readValue(type, Memory.alloc(type.typeLayout.stride).writePointer(object));
  } finally {
    release(object);
  }
}

function structFieldsOf(metadata: Metadata): StoredField[] {
  return [...enumerateInstanceFields(metadata, NULL)].map(({ name, type, address: offset, storage }) => ({
    name,
    type: type ? nameOfType(type) : UNKNOWN_TYPE,
    canDangle: storage === "unmanaged",
    readAt: (address) => {
      if (!type) return null;
      return (storage === "weak" ? weakValueAt : valueAt)(type, address.add(offset.toInt32()));
    },
  }));
}

function classFieldsOf(metadata: Metadata): StoredField[] {
  return classChainOf(metadata)
    .filter((cls) => cls.isTypeMetadata)
    .reverse()
    .flatMap((cls) => {
      const { description } = cls;
      const genericArguments = description.isGeneric ? cls.genericArguments : null;
      return fieldsOfSwiftClass(cls).map(({ field, offset }): StoredField => {
        const { name } = field;
        const type = resolveFieldType(field, description, genericArguments);
        return {
          name,
          type: type ? nameOfType(type) : UNKNOWN_TYPE,
          canDangle: field.referenceStorage === "unmanaged",
          readAt: (address) => {
            if (!type) return null;
            return (field.referenceStorage === "weak" ? weakValueAt : valueAt)(type, address.add(offset));
          },
        };
      });
    });
}

// Of a class that the Objective-C runtime gives, which can also be one of Objective-C, with superclasses of Swift or without.
export const storedFieldsOfClass = (objcClass: NativePointer): StoredField[] => classFieldsOf(new Metadata(objcClass));

// Those of a class have the fields of its superclasses first.
export const storedFieldsOf = cachedByType((typeName): StoredField[] => {
  const metadata = metadataOfType(typeName);
  if (metadata?.kind === MetadataKind.Struct) return structFieldsOf(metadata);
  return metadata?.kind === MetadataKind.Class ? classFieldsOf(metadata) : [];
});

// The type of the payload of each case that has one.
export const payloadTypesOf = cachedByType((typeName): ReadonlyMap<string, string> => {
  const metadata = metadataOfType(typeName);
  if (metadata?.kind !== MetadataKind.Enum) return new Map();
  return new Map(
    [...enumerateFields(metadata.description)].flatMap((field) => {
      const payload = field.mangledTypeName === null ? null : fieldTypeIn(metadata, field);
      return payload ? [[field.name, nameOfType(payload)] as const] : [];
    }),
  );
});
