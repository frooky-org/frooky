import Swift from "frida-swift-bridge";
import {
  ContextDescriptor,
  ContextDescriptorKind,
  enumerateProtocolConformances,
  enumerateProtocols,
  enumerateTypeContextDescriptors,
  findType,
  ProtocolConformance,
  swiftClasses,
  swiftTypes,
} from "frida-swift-bridge/abi";
import { moduleRegistry } from "../../shared/gum/moduleRegistry";
import type { SwiftTypeKind } from "../../shared/hook/hookDeclaration";
import { compileNamePattern } from "../../shared/namePattern";
import { isInApp } from "../appBundle";
import { FROZEN_SWIFT_TYPES } from "./frozenSwiftTypes.generated";

export type TypeEntry = {
  kind: SwiftTypeKind;
  qualifiedName: string;
  names: string[];
  module: Module;
  // Another one that has methods of it, as an extension there makes it implement a protocol.
  extensionModule?: Module;
  // The address of its context descriptor, which no other type has.
  descriptor: NativePointer;
};

export type Implementation = {
  protocol: TypeEntry;
  // What the binary says about how the type implements it, unless a superclass does.
  conformance?: ProtocolConformance;
  // Whether a library of iOS adds it to a type of another one, e.g. SwiftUI to `URL`.
  isAddedByLibrary?: boolean;
};

const typeEntriesByModule = new Map<string, TypeEntry[]>();
let modulesTracked = false;

export function typeNameSuffixes(qualifiedName: string): string[] {
  const parts = qualifiedName.split(".");
  return parts.map((_, i) => parts.slice(i).join("."));
}

function descriptorKind(descriptor: ContextDescriptor): SwiftTypeKind | undefined {
  switch (descriptor.kind) {
    case ContextDescriptorKind.Class:
      return "class";
    case ContextDescriptorKind.Struct:
      return "struct";
    case ContextDescriptorKind.Enum:
      return "enum";
    case ContextDescriptorKind.Protocol:
      return "protocol";
    default:
      return undefined;
  }
}

function toTypeEntry(descriptor: ContextDescriptor, kind: SwiftTypeKind, module: Module): TypeEntry | undefined {
  const qualifiedName = descriptor.fullTypeName;
  if (!qualifiedName) return undefined;
  const names = typeNameSuffixes(qualifiedName);
  return { kind, qualifiedName, names, module, descriptor: descriptor.handle.strip() };
}

function entryOf(descriptor: ContextDescriptor): TypeEntry | undefined {
  const kind = descriptorKind(descriptor);
  const module = kind && moduleRegistry.findByAddress(descriptor.handle.strip());
  return module ? toTypeEntry(descriptor, kind, module) : undefined;
}

// A binary doesn't record which public structs of a library are `@frozen`, so without this list the bridge passes
// some `@frozen` structs of Apple's frameworks by address instead of in registers.
let frozenTypesSeeded = false;

export function seedFrozenSdkTypes(): void {
  if (frozenTypesSeeded) return;
  frozenTypesSeeded = true;
  for (const [module, names] of Object.entries(FROZEN_SWIFT_TYPES)) {
    for (const name of names) {
      Swift.markFrozen(`${module}.${name}`);
    }
  }
}

function ensureModulesTracked(): void {
  if (modulesTracked) return;
  modulesTracked = true;
  moduleRegistry.ensureObserved();
  moduleRegistry.onLoadSync(() => (loaded = undefined), "ranges");
  moduleRegistry.onUnloadSync((module) => {
    loaded = undefined;
    typeEntriesByModule.delete(`${module.path}@${module.base}`);
  });
}

// Reads `__swift5_types` and `__swift5_types2` directly for late-loaded modules so `ApiResolver("swift")` does not
// re-index every image in the process on each module load.
function entriesInModule(module: Module): readonly TypeEntry[] {
  ensureModulesTracked();
  const key = `${module.path}@${module.base}`;
  let entries = typeEntriesByModule.get(key);
  if (!entries) {
    seedFrozenSdkTypes();
    const scanned: TypeEntry[] = [];
    try {
      for (const ptr of enumerateTypeContextDescriptors(module)) {
        const descriptor = new ContextDescriptor(ptr);
        const kind = descriptorKind(descriptor);
        if (!kind) continue;
        const entry = toTypeEntry(descriptor, kind, module);
        if (entry) scanned.push(entry);
      }
    } catch {
      // Module may have been unloaded concurrently.
      return scanned;
    }
    entries = scanned;
    typeEntriesByModule.set(key, entries);
  }
  return entries;
}

// The resolver spells nested types in cross-module extensions as `(extension in M):Outer<A>.Inner`; allowing `*`
// before each `.` and before the first segment matches qualified names, suffixes, and generic outer contexts in C.
const resolverFilterFor = (declaredName: string): string => `*${declaredName.replace(/\./g, "*.")}`.replace(/\*+/g, "*");

// Two files can each have a private type of one name, and two modules an extension with one. A type of C isn't ambiguous,
// although each module that uses it describes it again.
export function isAmbiguousTypeName(qualifiedName: string): boolean {
  if (/^__C\.\w+$/.test(qualifiedName)) return false;
  const types = [...swiftTypes(resolverFilterFor(qualifiedName))].filter(({ fullTypeName }) => fullTypeName === qualifiedName);
  return new Set(types.map(({ handle }) => handle.toString())).size > 1;
}

const SUPERCLASS_OFFSET = 0x14;
const DIRECT_REFERENCE = 1;
const INDIRECT_REFERENCE = 2;

// The descriptor of a superclass that is a Swift class too, or of the generic class that it is a specialization of. It is read from the
// binary: the runtime only creates a class that extends one of another framework when the app first uses it.
function superclassDescriptorOf(descriptor: NativePointer): NativePointer | undefined {
  const field = descriptor.add(SUPERCLASS_OFFSET);
  const offset = field.readS32();
  if (offset === 0) return undefined;
  const mangledName = field.add(offset);
  const kind = mangledName.readU8();
  // Text is the name of a class of Objective-C.
  if (kind !== DIRECT_REFERENCE && kind !== INDIRECT_REFERENCE) return undefined;
  const reference = mangledName.add(1);
  const target = reference.add(reference.readS32());
  return (kind === DIRECT_REFERENCE ? target : target.readPointer()).strip();
}

export function superclassOf({ kind, descriptor }: TypeEntry): TypeEntry | undefined {
  const superclass = kind === "class" ? superclassDescriptorOf(descriptor) : undefined;
  return superclass && entryOf(new ContextDescriptor(superclass));
}

type LoadedTypes = {
  resolver: ApiResolver;
  // By the descriptor of the type.
  implementations: Map<string, Implementation[]>;
  // The same of the binaries of the app, also by the descriptor of the type.
  appConformances?: Map<string, ProtocolConformance[]>;
  // By the descriptor of the class that they extend themselves.
  directSubclasses?: Map<string, ContextDescriptor[]>;
};

// Undefined once another module loads, as a resolver only knows those that were loaded when it was created. The bridge has one of its own
// for types.
let loaded: LoadedTypes | undefined;

function loadedTypes(): LoadedTypes {
  ensureModulesTracked();
  return (loaded ??= { resolver: new ApiResolver("swift"), implementations: new Map() });
}

const swiftMatches = (query: string): ApiResolverMatch[] => loadedTypes().resolver.enumerateMatches(query);

function subclassIndex(): ReadonlyMap<string, ContextDescriptor[]> {
  const types = loadedTypes();
  if (!types.directSubclasses) {
    const index = new Map<string, ContextDescriptor[]>();
    for (const descriptor of swiftClasses()) {
      const superclass = superclassDescriptorOf(descriptor.handle.strip())?.toString();
      if (superclass === undefined) continue;
      const subclasses = index.get(superclass);
      if (subclasses) subclasses.push(descriptor);
      else index.set(superclass, [descriptor]);
    }
    types.directSubclasses = index;
  }
  return types.directSubclasses;
}

// All that extend the class, or only those in the modules.
export function subclassesOf(entry: TypeEntry, addedModules?: readonly Module[]): TypeEntry[] {
  if (addedModules) return addedModules.flatMap((module) => entriesInModule(module).filter((each) => isSubclassOf(each, entry)));
  const index = subclassIndex();
  const subclasses = [...(index.get(entry.descriptor.toString()) ?? [])];
  // The list grows by the subclasses of each.
  for (let i = 0; i < subclasses.length; i++) subclasses.push(...(index.get(subclasses[i].handle.strip().toString()) ?? []));
  return subclasses.flatMap((descriptor) => entryOf(descriptor) ?? []);
}

function isSubclassOf({ kind, descriptor }: TypeEntry, superclass: TypeEntry): boolean {
  if (kind !== "class") return false;
  for (let each = superclassDescriptorOf(descriptor); each; each = superclassDescriptorOf(each)) if (each.equals(superclass.descriptor)) return true;
  return false;
}

// Like findSwiftTypes(), but a pattern stands for no protocol.
export function findSwiftProtocols(declaredName: string, addedModules?: readonly Module[]): TypeEntry[] {
  if (declaredName.includes("*")) return [];
  const descriptors = addedModules
    ? addedModules.flatMap((module) => [...enumerateProtocols(module)])
    : [declaredName, `*.${declaredName}`].flatMap((name) => swiftMatches(`protocols:*!${name}`)).map(({ address }) => new ContextDescriptor(address));
  const protocols = descriptors.flatMap((descriptor) => entryOf(descriptor) ?? []).filter(({ names }) => names.includes(declaredName));
  const byFullName = protocols.find(({ qualifiedName }) => qualifiedName === declaredName);
  return byFullName ? [byFullName] : protocols;
}

// The types that implement the protocol, without the subclasses of a class that does.
export function typesImplementing(protocol: TypeEntry, addedModules?: readonly Module[]): { entry: TypeEntry; conformance: ProtocolConformance }[] {
  const conformances = addedModules
    ? addedModules.flatMap((module) => [...enumerateProtocolConformances(module)])
    : swiftMatches(`conformances:*!${protocol.qualifiedName}`).map(({ address }) => new ProtocolConformance(address));
  return conformances.flatMap((conformance) => {
    const { typeDescriptor } = conformance;
    if (!typeDescriptor || !conformance.protocol?.handle.strip().equals(protocol.descriptor)) return [];
    const entry = entryOf(new ContextDescriptor(typeDescriptor));
    if (!entry) return [];
    const module = moduleRegistry.findByAddress(conformance.handle.strip());
    return { entry: module && module.path !== entry.module.path ? { ...entry, extensionModule: module } : entry, conformance };
  });
}

// Those that the type implements, also by a superclass. Each search takes milliseconds, and a hook file often has many hooks of a type.
export function protocolsOf(entry: TypeEntry): readonly Implementation[] {
  const { implementations } = loadedTypes();
  const key = entry.descriptor.toString();
  let found = implementations.get(key);
  if (!found) implementations.set(key, (found = findProtocolsOf(entry)));
  return found;
}

// Those that the binaries of the app say it implements itself. Read at once, as a pattern can stand for all types of the app.
export function appImplementationsOf({ descriptor }: TypeEntry, isWanted: (conformance: ProtocolConformance) => boolean): Implementation[] {
  const types = loadedTypes();
  if (!types.appConformances) {
    const conformances = new Map<string, ProtocolConformance[]>();
    for (const module of moduleRegistry.modules()) {
      if (!isInApp(module.base)) continue;
      for (const conformance of enumerateProtocolConformances(module)) {
        const key = conformance.typeDescriptor?.strip().toString();
        if (key === undefined) continue;
        const known = conformances.get(key);
        if (known) known.push(conformance);
        else conformances.set(key, [conformance]);
      }
    }
    types.appConformances = conformances;
  }
  return (types.appConformances.get(descriptor.toString()) ?? []).flatMap((conformance) => {
    const protocol = isWanted(conformance) && conformance.protocol && entryOf(conformance.protocol);
    return protocol ? [{ protocol, conformance }] : [];
  });
}

function findProtocolsOf(entry: TypeEntry): Implementation[] {
  const found = new Map<string, Implementation>();
  for (let type: TypeEntry | undefined = entry; type; type = superclassOf(type)) {
    for (const { address } of swiftMatches(`conformances:${nameInResolver(type)}!*`)) {
      const conformance = new ProtocolConformance(address);
      const protocol = conformance.typeDescriptor?.strip().equals(type.descriptor) ? conformance.protocol : null;
      const key = protocol?.handle.strip().toString();
      const protocolEntry = protocol && !found.has(key!) ? entryOf(protocol) : undefined;
      if (!protocolEntry) continue;
      const module = moduleRegistry.findByAddress(address.strip());
      const isAddedByLibrary = module !== null && module.path !== type.module.path && !isInApp(module.base);
      found.set(key!, { protocol: protocolEntry, ...(type === entry && { conformance }), ...(isAddedByLibrary && { isAddedByLibrary }) });
    }
  }
  return [...found.values()];
}

// Its full name, unless it is in an extension of a type of another module: more wildcards take five times as long.
function nameInResolver({ qualifiedName, descriptor }: TypeEntry): string {
  for (let context = new ContextDescriptor(descriptor).parent; context; context = context.parent) {
    if (context.kind === ContextDescriptorKind.Extension) return resolverFilterFor(qualifiedName);
  }
  return qualifiedName;
}

// The type with this full name, or else all whose name ends with it (e.g. MD5 matches CryptoKit.Insecure.MD5).
export function findSwiftTypes(declaredName: string, addedModules?: readonly Module[]): Map<string, TypeEntry> {
  const found = new Map<string, TypeEntry>();
  const isPattern = declaredName.includes("*");
  const matches = isPattern
    ? (() => {
        const pattern = compileNamePattern(declaredName);
        return (names: readonly string[]) => names.some((name) => pattern.test(name));
      })()
    : (names: readonly string[]) => names.includes(declaredName);

  if (addedModules) {
    for (const module of addedModules) {
      for (const entry of entriesInModule(module)) {
        if (matches(entry.names)) found.set(entry.qualifiedName, entry);
      }
    }
    const byFullName = found.get(declaredName);
    return byFullName ? new Map([[declaredName, byFullName]]) : found;
  }

  seedFrozenSdkTypes();
  // The bridge remembers a type that it finds by its full name, and needs it again to hook the methods.
  const byFullName = !isPattern && declaredName.includes(".") ? findType(declaredName) : null;
  for (const descriptor of byFullName ? [byFullName] : swiftTypes(resolverFilterFor(declaredName))) {
    const qualifiedName = descriptor.fullTypeName;
    if (!qualifiedName || found.has(qualifiedName) || !matches(typeNameSuffixes(qualifiedName))) continue;
    const entry = entryOf(descriptor);
    if (entry) found.set(qualifiedName, entry);
  }
  return found;
}
