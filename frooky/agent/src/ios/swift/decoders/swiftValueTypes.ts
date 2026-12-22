import ObjC from "frida-objc-bridge";
import Swift, { EnumType, StructType } from "frida-swift-bridge";
import { MetadataKind, resolveType } from "frida-swift-bridge/abi";
import type { TypeExpr } from "frida-swift-bridge/abi";
import { GENERIC_PARAMETER, parseSwiftType, withoutOptionalLayers } from "../swiftTypeNames";
import { isSwiftBridgeObject } from "./swiftBridging";

// Demangled symbols leave only generic parameters and `Any` without a module.
export function qualifySwiftType(type: string): string {
  const trimmed = type.trim();
  return /^[A-Za-z_]\w*$/.test(trimmed) && trimmed !== "Any" && !GENERIC_PARAMETER.test(trimmed) ? `Swift.${trimmed}` : trimmed;
}

export function stripOptionalLayers(typeName: string): string {
  const type = parseSwiftType(typeName);
  return qualifySwiftType(type ? withoutOptionalLayers(type).text : typeName);
}

export function isDynamicSwiftType(typeName: string): boolean {
  const base = stripOptionalLayers(typeName);
  return base === "Any" || base.startsWith("any ") || GENERIC_PARAMETER.test(base.split(".")[0]);
}

// `[T]` and `[K : V]` as the names of their types, which is how the runtime names them.
function withoutCollectionSugar(type: TypeExpr): string {
  if (type.kind !== "nominal" || !type.text.startsWith("[")) return qualifySwiftType(type.text);
  return `${type.name}<${type.args.map(withoutCollectionSugar).join(", ")}>`;
}

// A hook decodes values of the same few types again and again.
function cachedByType<T>(parse: (typeName: string) => T): (typeName: string) => T {
  const results = new Map<string, T>();
  return (typeName) => {
    if (!results.has(typeName)) results.set(typeName, parse(typeName));
    return results.get(typeName)!;
  };
}

export const baseTypeOf = cachedByType((typeName) => {
  const type = parseSwiftType(typeName);
  return type ? withoutCollectionSugar(withoutOptionalLayers(type)) : qualifySwiftType(typeName);
});

export const tupleElementsOf = cachedByType((typeName) => {
  const type = parseSwiftType(typeName);
  if (type?.kind !== "tuple") return undefined;
  return type.elements.map(({ label, type: element }) => ({ ...(label && { label }), type: qualifySwiftType(element.text) }));
});

export function isFunctionType(typeName: string): boolean {
  return parseSwiftType(typeName)?.kind === "function";
}

const objcClasses = new Map<string, boolean>();

export function isObjcClassName(typeName: string): boolean {
  if (!typeName.startsWith("__C.")) return false;
  const ident = typeName.slice(4);
  if (!objcClasses.has(ident)) {
    objcClasses.set(ident, ObjC.available && Object.prototype.hasOwnProperty.call(ObjC.classes, ident));
  }
  return objcClasses.get(ident)!;
}

const memberTypeCache = new Map<string, Map<string, string> | null>();

export function memberTypesOf(typeName: string): Map<string, string> | null {
  if (memberTypeCache.has(typeName)) return memberTypeCache.get(typeName)!;
  let map: Map<string, string> | null = null;
  try {
    const facade = Swift.type(typeName);
    const reflection = facade?.$type;
    if (reflection instanceof StructType) {
      map = new Map();
      for (const f of reflection.fields) {
        if (f.type) map.set(f.name, f.type.name);
      }
    } else if (reflection instanceof EnumType) {
      map = new Map();
      for (const c of reflection.cases) {
        if (c.type) map.set(c.name, c.type.name);
      }
    }
  } catch {
    map = null;
  }
  memberTypeCache.set(typeName, map);
  return map;
}

export const isSwiftClassName = cachedByType((typeName) => {
  try {
    return resolveType(typeName)?.kind === MetadataKind.Class;
  } catch {
    return false;
  }
});

export function runtimeBaseType(raw: unknown, baseType: string): string {
  return isSwiftBridgeObject(raw) ? stripOptionalLayers(raw.$type.name) : baseType;
}
