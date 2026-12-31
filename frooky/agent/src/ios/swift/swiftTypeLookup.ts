import type { Implementation, TypeEntry } from "./swiftRuntimeTypes";
import { findSwiftProtocols, findSwiftTypes, subclassesOf, typesImplementing } from "./swiftRuntimeTypes";

// How the hook file means a type: by its name or a pattern, as one that implements the protocol of this name, or only as a subclass of a
// class with the name.
export type FoundType =
  { entry: TypeEntry; by: "name" } | { entry: TypeEntry; by: "superclass" } | ({ entry: TypeEntry; by: "protocol" } & Implementation);

// The types with the name or the pattern of a hook file, a protocol with the name and all types that implement it, and the subclasses if
// the hook file includes them.
export class SwiftTypeLookup {
  // By the name, the pattern or a protocol, without the protocols themselves and other subclasses.
  readonly types: TypeEntry[] = [];
  readonly protocols: TypeEntry[] = [];
  private readonly found = new Set<string>();
  private readonly withSubclasses: TypeEntry[] = [];
  private readonly implementingClasses: FoundType[] = [];

  constructor(
    private readonly typeName: string,
    private readonly includeSubclasses: boolean,
  ) {}

  // Whether a module that loads later can have more of them.
  get isOpen(): boolean {
    return this.typeName.includes("*") || this.protocols.length > 0 || this.withSubclasses.length > 0;
  }

  // All that are loaded, or those of the modules. Keyed by the address of the type.
  find(addedModules?: readonly Module[]): Map<string, FoundType> {
    const found = new Map<string, FoundType>();
    const named = [...findSwiftTypes(this.typeName, addedModules).values()];
    for (const entry of named) this.addNamed(entry, found);
    // A type with the full name is the only one that is meant.
    const isFullName = [...named, ...this.types].some(({ qualifiedName }) => qualifiedName === this.typeName);
    for (const protocol of isFullName ? [] : findSwiftProtocols(this.typeName, addedModules)) {
      if (this.add({ entry: protocol, by: "name" }, found)) this.protocols.push(protocol);
    }
    for (const protocol of this.protocols) {
      for (const type of typesImplementing(protocol, addedModules)) this.addImplementing({ ...type, by: "protocol", protocol }, found, addedModules);
    }
    // A class of a module that loads later can extend one that implements the protocol already.
    if (addedModules) for (const type of [...this.implementingClasses]) this.addSubclasses(type, found, addedModules);
    for (const entry of this.withSubclasses) this.addSubclasses({ entry, by: "superclass" }, found, addedModules);
    return found;
  }

  private addNamed(entry: TypeEntry, found: Map<string, FoundType>): void {
    if (!this.add({ entry, by: "name" }, found)) return;
    this.types.push(entry);
    if (this.includeSubclasses && entry.kind === "class") this.withSubclasses.push(entry);
  }

  // The subclasses of a class that implements a protocol implement it too.
  private addImplementing(type: FoundType, found: Map<string, FoundType>, addedModules?: readonly Module[]): void {
    if (!this.add(type, found)) return;
    this.types.push(type.entry);
    if (type.entry.kind !== "class") return;
    this.implementingClasses.push(type);
    this.addSubclasses(type, found, addedModules);
  }

  // Each is found like its superclass.
  private addSubclasses(superclass: FoundType, found: Map<string, FoundType>, addedModules?: readonly Module[]): void {
    const isImplementing = superclass.by === "protocol";
    for (const entry of subclassesOf(superclass.entry, addedModules)) {
      const type: FoundType = isImplementing ? { entry, by: "protocol", protocol: superclass.protocol } : { ...superclass, entry };
      if (this.add(type, found) && isImplementing) this.types.push(entry);
    }
  }

  private add(type: FoundType, found: Map<string, FoundType>): boolean {
    const key = type.entry.descriptor.toString();
    if (this.found.has(key)) return false;
    this.found.add(key);
    found.set(key, type);
    return true;
  }
}
