import type { SwiftHookDeclaration, SwiftParamDeclaration, SwiftTypeKind } from "../../../shared/hook/hookDeclaration";
import { logger } from "../../../shared/logger";
import { plural } from "../../../shared/utils";
import type { SwiftMethodSignature } from "../swiftMethodDeclaration";
import { isInout, isMangledSwiftSymbol, matchesSwiftMethodDeclaration, matchesSwiftMethodName, withoutInout } from "../swiftMethodDeclaration";
import type { SwiftMethodDetails } from "../swiftMethodSymbols";
import { ambiguousTypeOf, findDeclaredMethods, findMethodBySymbol, findProtocolCode, findTypeMethods, signatureOf } from "../swiftMethodSymbols";
import type { Implementation, TypeEntry } from "../swiftRuntimeTypes";
import { appImplementationsOf, protocolsOf, superclassOf } from "../swiftRuntimeTypes";
import type { FoundType, SwiftTypeLookup } from "../swiftTypeLookup";
import { matchesSwiftType } from "../swiftTypeNames";
import { isStrippedInApp, SwiftWitnesses } from "../swiftWitnesses";
import { formatSwiftMethodSelector } from "./swiftHook";

export type ResolvedSwiftMethod = {
  method: SwiftMethodDetails;
  signature: SwiftMethodSignature;
  // The type that has the code, or the protocol whose calls of the method don't run that.
  owner: TypeEntry;
  // The type whose method it is: the owner, or the one behind the calls of a protocol.
  implementing: TypeEntry;
  // Of the event: what the hook file means, or the pattern if only the object of a call says which type it is.
  swiftType: string;
  swiftKind: SwiftTypeKind;
  // The names of the types that only inherit it, by the address of their descriptor: the hook is for the calls on them.
  inheritedBy?: Map<string, string>;
  // The type whose method it is, if only the protocol has a name for it.
  witnessOf?: TypeEntry;
};

// A hook is on the code that the type of the hook file runs: its own, the closest one that a class inherits, or that of a protocol. A
// protocol stands for all types that implement it, and with `includeSubclasses`, a class for all classes below it.
export function resolveSwiftMethods(found: readonly FoundType[], lookup: SwiftTypeLookup, declaration: SwiftHookDeclaration): ResolvedSwiftMethod[] {
  const resolution = new MethodResolution(lookup, declaration);
  for (const type of found) {
    if (type.entry.kind === "protocol") resolution.hookProtocol(type.entry);
    else if (type.by === "name") resolution.hookType(type.entry);
    else if (type.by === "protocol") resolution.hookImplementing(type.entry, type);
    else if (declaration.includeSubclasses) resolution.hookSubclass(type.entry);
  }
  return resolution.finish();
}

type Candidate = { method: SwiftMethodDetails; signature: SwiftMethodSignature };

// What an overriding method has in common with the one that it overrides.
const overloadKey = ({ methodName, argLabels, argTypeNames }: SwiftMethodSignature): string => JSON.stringify([methodName, argLabels, argTypeNames]);

const selectorOf = ({ methodName, argLabels }: SwiftMethodSignature): string => formatSwiftMethodSelector(methodName, argLabels);

class MethodResolution {
  // By the symbol of the method, as several classes can inherit the same one.
  private readonly resolved = new Map<string, ResolvedSwiftMethod>();
  private readonly mismatches = new Set<string>();
  private readonly methodsByType = new Map<string, Candidate[]>();
  private readonly witnesses = new SwiftWitnesses();
  private readonly allTypes: ReadonlySet<string>;
  private readonly bySymbol: boolean;
  private readonly isMethodPattern: boolean;
  private readonly isTypePattern: boolean;
  private readonly isInitializer: boolean;
  private readonly isInheritable: boolean;
  // Of an exact method, but not of an initializer, whose symbols don't have the name.
  private readonly methodName?: string;
  private readonly hasManyTypes: boolean;

  constructor(
    private readonly lookup: SwiftTypeLookup,
    private readonly declaration: SwiftHookDeclaration,
  ) {
    const { swiftType, method } = declaration;
    this.allTypes = new Set(lookup.types.map(({ descriptor }) => descriptor.toString()));
    this.bySymbol = isMangledSwiftSymbol(method);
    this.isMethodPattern = method.includes("*");
    this.isTypePattern = swiftType.includes("*");
    this.isInitializer = /^\s*init\b/.test(method);
    this.isInheritable = !this.bySymbol && !this.isInitializer;
    if (this.isInheritable && !this.isMethodPattern) this.methodName = /^\s*(\w+)/.exec(method)?.[1];
    this.hasManyTypes = this.isTypePattern || lookup.protocols.length > 0 || declaration.includeSubclasses === true;
  }

  hookType(entry: TypeEntry): void {
    const own = this.methodsOf(entry);
    for (const candidate of own) this.add(candidate, entry);
    const withoutName = this.bySymbol ? [] : this.hookWitnessesWithoutName(entry, own, appImplementationsOf(entry, isStrippedInApp));
    if (!this.isInheritable) return;
    const inherited = entry.kind === "class" ? this.hookInherited(entry, own) : [];
    // A pattern would match hundreds of methods, e.g. those of Sequence.
    if (this.isTypePattern || this.isMethodPattern) return;
    const implementations = protocolsOf(entry);
    this.hookWitnesses(entry, own, implementations);
    this.hookProtocolsOf(entry, [...own, ...withoutName, ...inherited], implementations);
  }

  hookImplementing(entry: TypeEntry, implementation: Implementation): void {
    const own = this.methodsOf(entry).filter(({ signature }) => this.isDeclared(signature));
    const { conformance, protocol } = implementation;
    for (const candidate of own) this.add(candidate, entry, protocol);
    if (!this.bySymbol && conformance && isStrippedInApp(conformance)) this.hookWitnessesWithoutName(entry, own, [implementation], protocol);
    if (!this.isInheritable) return;
    this.hookWitnesses(entry, own, [implementation], protocol);
    if (entry.kind === "class") this.hookInherited(entry, own, protocol);
  }

  hookProtocol(entry: TypeEntry): void {
    for (const candidate of this.protocolCodeOf(entry)) this.add(candidate, entry);
  }

  // Only its versions of the methods of the superclass.
  hookSubclass(entry: TypeEntry): void {
    const own = this.methodsOf(entry);
    if (own.length === 0) return;
    const { superclass, overloads } = this.overloadsAbove(entry);
    for (const candidate of own) if (overloads.has(overloadKey(candidate.signature))) this.add(candidate, entry, superclass);
  }

  finish(): ResolvedSwiftMethod[] {
    const { swiftType, method } = this.declaration;
    if (this.resolved.size === 0)
      this.mismatches.forEach((message) => (this.isMethodPattern || this.isTypePattern ? logger.debug : logger.warn)(message));
    const methods = [...this.resolved.values()];
    const owners = new Set(methods.filter(({ inheritedBy }) => inheritedBy).map(({ owner }) => owner.qualifiedName));
    for (const owner of owners) {
      const [subject, only] = this.isTypePattern
        ? [`Classes that match '${swiftType}' inherit`, "these classes and their subclasses"]
        : this.lookup.protocols.length > 0
          ? [`Classes that implement '${swiftType}' inherit`, "these classes and their subclasses"]
          : [`'${swiftType}' inherits`, `'${swiftType}'`];
      logger.info(`${subject} '${method}' from '${owner}'. Only the calls on ${only} are recorded.`);
    }
    return methods;
  }

  // `named` is the type or the protocol of the hook file.
  private add({ method, signature }: Candidate, owner: TypeEntry, named = owner): void {
    const { qualifiedName: swiftType, kind: swiftKind } = named;
    this.resolved.set(method.mangledName, { method, signature, owner, implementing: owner, swiftType, swiftKind });
  }

  private addInherited({ method, signature }: Candidate, owner: TypeEntry, entry: TypeEntry, protocol?: TypeEntry): void {
    let known = this.resolved.get(method.mangledName);
    if (!known) {
      const { qualifiedName: swiftType, kind: swiftKind } = protocol ?? entry;
      const named = this.isTypePattern ? { swiftType: this.declaration.swiftType, swiftKind } : { swiftType, swiftKind };
      this.resolved.set(method.mangledName, (known = { method, signature, owner, implementing: owner, ...named, inheritedBy: new Map() }));
    }
    known.inheritedBy?.set(entry.descriptor.toString(), entry.qualifiedName);
  }

  private hookWitnesses(entry: TypeEntry, own: readonly Candidate[], implementations: readonly Implementation[], named = entry): void {
    const { qualifiedName: swiftType, kind: swiftKind } = named;
    for (const candidate of own) {
      const { mangledName } = candidate.method;
      for (const { method, signature, protocol } of this.witnesses.withoutCallOf(candidate, entry, implementations)) {
        // The events have the symbol of the method, with which a hook file can declare it.
        const resolved = { method: { ...method, mangledName }, signature, owner: protocol, implementing: entry, swiftType, swiftKind };
        this.resolved.set(`${mangledName} ${protocol.qualifiedName}`, resolved);
      }
    }
  }

  // An initializer of a class gets no object yet, unlike its other methods.
  private hookWitnessesWithoutName(
    entry: TypeEntry,
    own: readonly Candidate[],
    implementations: readonly Implementation[],
    named = entry,
  ): Candidate[] {
    const { qualifiedName: swiftType, kind: swiftKind } = named;
    const found: Candidate[] = [];
    for (const implementation of implementations) {
      const witnesses = this.witnesses.withoutName(implementation, own, (method) => this.select([method]).length > 0);
      for (const { method, signature, protocol } of witnesses) {
        if (entry.kind === "class" && signature.methodName === "init") continue;
        const resolved = { method, signature, owner: protocol, implementing: entry, swiftType, swiftKind, witnessOf: entry };
        this.resolved.set(`${method.mangledName} ${entry.descriptor}`, resolved);
        found.push({ method, signature });
      }
    }
    return found;
  }

  // Those of all superclasses that no class below them overrides. Only the superclass itself can call a private one.
  private hookInherited(entry: TypeEntry, own: readonly Candidate[], protocol?: TypeEntry): Candidate[] {
    const known = new Set(own.map(({ signature }) => overloadKey(signature)));
    const inherited: Candidate[] = [];
    for (const superclass of this.superclassesOf(entry)) {
      const added = this.inheritableMethodsOf(superclass).filter(
        ({ signature }) => !known.has(overloadKey(signature)) && (!protocol || this.isDeclared(signature)),
      );
      for (const candidate of added) {
        known.add(overloadKey(candidate.signature));
        inherited.push(candidate);
        if (!candidate.method.isStatic) this.addInherited(candidate, superclass, entry, protocol);
        // No object says which class the call is for.
        else if (!this.isMethodPattern && !this.isTypePattern) this.warnInheritedStatic(entry, superclass, candidate);
      }
    }
    return inherited;
  }

  private warnInheritedStatic({ qualifiedName: className }: TypeEntry, { qualifiedName: declaringClass }: TypeEntry, { signature }: Candidate): void {
    logger.warn(`Skipping '${selectorOf(signature)}': '${className}' inherits this static method from '${declaringClass}': hook it there.`);
  }

  // Up to one whose methods are hooked for all of its objects already, as the pattern matches it too, or as it implements the protocol too.
  private *superclassesOf(entry: TypeEntry): Generator<TypeEntry> {
    for (let superclass = superclassOf(entry); superclass; superclass = superclassOf(superclass)) {
      if (this.allTypes.has(superclass.descriptor.toString())) return;
      yield superclass;
    }
  }

  // The code of a protocol runs for a method that the type neither has itself nor inherits.
  private hookProtocolsOf(entry: TypeEntry, hiding: readonly Candidate[], implementations: readonly Implementation[]): void {
    // The labels name one overload.
    if (hiding.length > 0 && this.declaration.method.includes("(")) return;
    const hidden = new Set(hiding.map(({ signature }) => selectorOf(signature)));
    for (const { protocol, isAddedByLibrary } of implementations) {
      // A type such as String implements protocols of 70 modules, and reading what all of them export takes longer than all else here. The
      // documentation of the type doesn't list these overloads either.
      if (hiding.length > 0 && isAddedByLibrary) continue;
      for (const candidate of this.protocolCodeOf(protocol, true)) {
        if (!hidden.has(selectorOf(candidate.signature))) this.addInherited(candidate, protocol, entry);
      }
    }
  }

  // From the closest superclass that the hook file means.
  private overloadsAbove(entry: TypeEntry): { superclass?: TypeEntry; overloads: ReadonlySet<string> } {
    const overloads = new Set<string>();
    let named: TypeEntry | undefined;
    for (let superclass = superclassOf(entry); superclass; superclass = superclassOf(superclass)) {
      if (!named && this.allTypes.has(superclass.descriptor.toString())) named = superclass;
      if (named) for (const { signature } of this.inheritableMethodsOf(superclass, true)) overloads.add(overloadKey(signature));
    }
    return { superclass: named, overloads };
  }

  private inheritableMethodsOf(entry: TypeEntry, withInitializers = false): Candidate[] {
    return this.methodsOf(entry).filter(({ method, signature }) => !method.isPrivate && (withInitializers || signature.methodName !== "init"));
  }

  private methodsOf(entry: TypeEntry): Candidate[] {
    const key = entry.descriptor.toString();
    let methods = this.methodsByType.get(key);
    if (!methods) {
      const modules = [entry.module, ...(entry.extensionModule ? [entry.extensionModule] : [])];
      // Other hooks of one type need its other methods too.
      const name = this.hasManyTypes ? this.methodName : undefined;
      const all = this.bySymbol ? this.methodBySymbol(entry) : modules.flatMap((module) => findTypeMethods(module, entry.qualifiedName, name));
      this.methodsByType.set(key, (methods = this.select(all)));
    }
    return methods;
  }

  // Without its initializers, which return a value of the type that implements it.
  private protocolCodeOf(protocol: TypeEntry, onlyExported = false): Candidate[] {
    if (this.isInitializer) return [];
    const { module, qualifiedName } = protocol;
    const code = this.bySymbol ? this.methodBySymbol(protocol) : findProtocolCode(module, qualifiedName, this.methodName, onlyExported);
    return this.select(code).filter(({ signature }) => signature.methodName !== "init");
  }

  private methodBySymbol({ module, qualifiedName }: TypeEntry): SwiftMethodDetails[] {
    const method = findMethodBySymbol(module, qualifiedName, this.declaration.method);
    return method ? [method] : [];
  }

  private declaredSelectors?: ReadonlySet<string>;

  // For a pattern of methods, whether a protocol of the hook file declares it: the types that implement it have other methods too.
  private isDeclared(signature: SwiftMethodSignature): boolean {
    if (!this.isMethodPattern) return true;
    if (!this.declaredSelectors) {
      const modules = [...new Map(this.lookup.types.map(({ module, extensionModule = module }) => [extensionModule.path, extensionModule])).values()];
      const declared = this.lookup.protocols.flatMap(({ module, qualifiedName }) => findDeclaredMethods(module, qualifiedName, modules));
      this.declaredSelectors = new Set(declared.map(selectorOf));
    }
    return this.declaredSelectors.has(selectorOf(signature));
  }

  // Those that the hook file means.
  private select(methods: readonly SwiftMethodDetails[]): Candidate[] {
    const { method: declared, params } = this.declaration;
    return methods.flatMap((method) => {
      const signature = signatureOf(method);
      if (!signature) {
        if (this.bySymbol || matchesSwiftMethodName(method.name, declared)) {
          logger.warn(`Skipping '${method.name}': frooky can't parse its demangled symbol`);
        }
        return [];
      }
      if (!this.bySymbol && !matchesSwiftMethodDeclaration(signature, declared)) return [];
      const mismatch = params && paramMismatch(params, signature);
      if (mismatch) {
        this.mismatches.add(`Skipping '${method.name}' for the overload (${params.map(({ type }) => type).join(", ")}): ${mismatch}`);
        return [];
      }
      const ambiguousType = ambiguousTypeOf(method);
      if (ambiguousType) {
        logger.warn(`Skipping '${method.name}': several types are named '${ambiguousType}', and frooky can't tell them apart`);
        return [];
      }
      return [{ method, signature }];
    });
  }
}

function paramMismatch(params: SwiftParamDeclaration[], signature: SwiftMethodSignature): string | undefined {
  if (params.length !== signature.argTypeNames.length) {
    return `${plural(params.length, "param")} declared, but the method takes ${signature.argTypeNames.length} (without self)`;
  }
  for (const [i, param] of params.entries()) {
    const symbolType = signature.argTypeNames[i];
    if (isInout(param.type) !== isInout(symbolType) || !matchesSwiftType(withoutInout(param.type), withoutInout(symbolType))) {
      return `param ${i + 1}${param.name ? ` '${param.name}'` : ""} is declared as '${param.type}', but the method takes '${symbolType}'`;
    }
  }
  return undefined;
}
