import Swift, { isSwiftSymbol } from "frida-swift-bridge";
import { moduleRegistry } from "../../shared/gum/moduleRegistry";
import { setTimeoutOnJsThread } from "../../shared/jsThread";
import { isInApp } from "../appBundle";
import type { SwiftMethodSignature } from "./swiftMethodDeclaration";
import {
  isPrivateMethod,
  parseSwiftMethodSignature,
  typesWithOrigin,
  withoutOrigin,
  withoutStatic,
  withoutSymbolPrefix,
} from "./swiftMethodDeclaration";
import { isAmbiguousTypeName } from "./swiftRuntimeTypes";

export type SwiftMethodDetails = {
  name: string;
  address: NativePointer;
  allocatingAddress?: NativePointer;
  mangledName: string;
  isStatic?: boolean;
  isPrivate?: boolean;
  // Only calls the method of the object or of the type that implements the protocol.
  isDispatchThunk?: boolean;
};

type NamedAddress = { name: string; address: NativePointer };
// `names` has the name of each symbol on a line, which starts at the offset in `starts`.
// `byWord` has the symbols that contain a word already searched for, and `byMethod` those of the methods with a name, by their type.
type ModuleSymbols = {
  symbols: NamedAddress[];
  names: string;
  starts: Uint32Array;
  byWord: Map<string, NamedAddress[]>;
  byMethod: Map<string, Map<string, NamedAddress[]>>;
};

// Of the protocols of a library: their code in extensions, and by the name of the protocol, the methods that it declares.
type ProtocolExports = { code: ModuleSymbols; requirements: Map<string, SwiftMethodDetails[]> };

const MAX_CACHED_MODULES = 8;
// In a symbol: a protocol (`P`) with an extension (`E`) in its own module, which is `s` for the standard library. Its most common protocols
// have a code of two letters, e.g. `ST` for Sequence.
const PROTOCOL_EXTENSION = /PAAE|sE/;
const moduleSymbolsCache = new Map<string, ModuleSymbols>();
const typeMethodsCache = new Map<string, SwiftMethodDetails[]>();
const protocolExportsCache = new Map<string, ProtocolExports>();
const ambiguousTypesCache = new Map<string, boolean>();
const namedWitnessesCache = new Map<string, boolean>();
const signatures = new WeakMap<SwiftMethodDetails, { signature: SwiftMethodSignature | undefined }>();
let activeSymbolLookups = 0;
let cacheReleaseScheduled = false;

export function clearSymbolCaches(): void {
  moduleSymbolsCache.clear();
  typeMethodsCache.clear();
  protocolExportsCache.clear();
  ambiguousTypesCache.clear();
  namedWitnessesCache.clear();
}

export function retainSymbolCaches(): void {
  activeSymbolLookups++;
}

// Defers eviction until concurrent config loads finish so sibling hook files reuse scanned framework symbol tables.
export function releaseSymbolCaches(): void {
  activeSymbolLookups = Math.max(0, activeSymbolLookups - 1);
  if (activeSymbolLookups > 0 || cacheReleaseScheduled) return;
  cacheReleaseScheduled = true;
  setTimeoutOnJsThread(() => {
    cacheReleaseScheduled = false;
    if (activeSymbolLookups === 0) clearSymbolCaches();
  }, 0);
}

function toModuleSymbols(symbols: NamedAddress[]): ModuleSymbols {
  const starts = new Uint32Array(symbols.length);
  let start = 0;
  for (let i = 0; i < symbols.length; i++) {
    starts[i] = start;
    start += symbols[i].name.length + 1;
  }
  return { symbols, names: symbols.map(({ name }) => name).join("\n"), starts, byWord: new Map(), byMethod: new Map() };
}

// Includes function exports because dyld shared cache frameworks omit public methods from their symbol tables.
function moduleSymbols(module: Module): ModuleSymbols {
  let cached = moduleSymbolsCache.get(module.path);
  if (!cached) {
    cached = toModuleSymbols([...module.enumerateSymbols(), ...module.enumerateExports().filter(({ type }) => type === "function")]);
    if (moduleSymbolsCache.size >= MAX_CACHED_MODULES) {
      const oldest = moduleSymbolsCache.keys().next().value;
      if (oldest !== undefined) moduleSymbolsCache.delete(oldest);
    }
    moduleSymbolsCache.set(module.path, cached);
  }
  return cached;
}

function lineAt(starts: Uint32Array, offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle] <= offset) low = middle;
    else high = middle - 1;
  }
  return low;
}

// Searches all names as one text, as a loop over the 100,000 symbols and more of a framework takes longer.
function symbolsContaining({ symbols, names, starts, byWord }: ModuleSymbols, text: string): NamedAddress[] {
  const found: NamedAddress[] = [];
  let offset = names.indexOf(text);
  while (offset !== -1) {
    const line = lineAt(starts, offset);
    found.push(symbols[line]);
    offset = line + 1 < starts.length ? names.indexOf(text, starts[line + 1]) : -1;
  }
  byWord.set(text, found);
  return found;
}

// Without the `_` of Mach-O, and without imported symbols (e.g. from libswiftCore), which have address 0.
function definedSymbols(symbols: NamedAddress[], matches: (symbolName: string) => boolean): NamedAddress[] {
  const defined = new Map<string, NamedAddress>();
  for (const symbol of symbols) {
    if (!matches(symbol.name) || symbol.address.isNull()) continue;
    const address = symbol.address.strip();
    const name = withoutSymbolPrefix(symbol.name);
    const key = `${address}:${name}`;
    if (!defined.has(key)) defined.set(key, { name, address });
  }
  return [...defined.values()];
}

export function hasSwiftSymbols(module: Module): boolean {
  return moduleSymbols(module).symbols.some(({ name, address }) => isSwiftSymbol(name) && !address.isNull());
}

// Of the functions that Swift calls through a protocol, whose names a build for release strips, also from a framework that exports its API.
export function hasNamedWitnesses(module: Module): boolean {
  let hasNames = namedWitnessesCache.get(module.path);
  if (hasNames === undefined) {
    const symbols = moduleSymbolsCache.get(module.path)?.symbols ?? module.enumerateSymbols();
    namedWitnessesCache.set(module.path, (hasNames = symbols.some(({ name }) => name.endsWith("TW") && isSwiftSymbol(name))));
  }
  return hasNames;
}

// Undefined for a method of an extension with a `where` clause, `Type< where A: P>.method()`: the bridge doesn't know what
// such a method takes behind its arguments.
function memberTailOf(demangledWithoutStatic: string, typeName: string): string | undefined {
  const moduleName = typeName.slice(0, typeName.indexOf("."));
  // Most symbols are no methods, and withoutOrigin() takes longer than all other checks.
  if (!demangledWithoutStatic.startsWith(moduleName) && !demangledWithoutStatic.startsWith("(extension in ")) return undefined;
  const name = withoutOrigin(demangledWithoutStatic);
  return name.startsWith(`${typeName}.`) ? name.slice(typeName.length + 1) : undefined;
}

const IDENTIFIER_SUBWORDS = /[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|[0-9]+/g;
const STDLIB_SUBSTITUTION_SYMBOL = /^_?(?:\$[sS]|_T0)S/;

function subwords(identifier: string): string[] {
  const words = /^[A-Za-z0-9_$]+$/.test(identifier) ? (identifier.match(IDENTIFIER_SUBWORDS) ?? []) : [];
  return [...new Set(words)].sort((a, b) => b.length - a.length);
}

// The words of each type in `Module.Outer.Inner`, outermost first. Of a name that isn't plain, e.g. of a private type,
// only the last part is known to be in the symbol as it is written.
function typeSubwords(typeName: string): string[][] {
  const parts = typeName.split(".");
  return (/[<(]/.test(typeName) ? parts.slice(-1) : parts.slice(parts.length > 1 ? 1 : 0)).map(subwords);
}

function hasStdlibSubstitutions(typeName: string): boolean {
  return typeName.startsWith("Swift.") || typeName.startsWith("_Concurrency.");
}

// Word substitutions (`0A...`) only refer to words spelled earlier in the same symbol, so every subword of an ASCII
// type name still appears verbatim unless the type uses a standard-library `S...` substitution.
export function typeSymbolFilter(typeName: string): (symbolName: string) => boolean {
  const allowStdlibSubstitution = hasStdlibSubstitutions(typeName);
  const words = [...new Set(typeSubwords(typeName).flat())].sort((a, b) => b.length - a.length);
  return (symbolName: string) => {
    if (allowStdlibSubstitution && STDLIB_SUBSTITUTION_SYMBOL.test(symbolName)) return true;
    for (let i = 0; i < words.length; i++) {
      if (!symbolName.includes(words[i])) return false;
    }
    return isSwiftSymbol(symbolName);
  };
}

const MIN_SEARCH_WORD_LENGTH = 3;

// Searching a framework's names takes longer than checking the symbols found for another type. So the first search is for
// the outermost type, whose symbols include those of all types nested in it.
function candidateSymbols(module: ModuleSymbols, typeName: string): NamedAddress[] {
  if (hasStdlibSubstitutions(typeName)) return module.symbols;
  const words = typeSubwords(typeName);
  let fewest: NamedAddress[] | undefined;
  for (const word of words.flat()) {
    const known = module.byWord.get(word);
    if (known && (!fewest || known.length < fewest.length)) fewest = known;
  }
  if (fewest) return fewest;
  const longest = words.map(([word = ""]) => word);
  const word = longest.find(({ length }) => length >= MIN_SEARCH_WORD_LENGTH) ?? longest.find(({ length }) => length > 0);
  return word === undefined ? module.symbols : symbolsContaining(module, word);
}

const DISPATCH_THUNK_PREFIX = /^dispatch thunk of /;
const METHOD_PREFIXES = /^(?:dispatch thunk of )?(?:static |class )?/;

// A protocol can have thousands of types, and to search the symbols for each of them takes longer than to search them once for the method.
function symbolsByType(module: ModuleSymbols, methodName: string, words: readonly string[]): ReadonlyMap<string, NamedAddress[]> {
  let byType = module.byMethod.get(methodName);
  if (!byType) {
    module.byMethod.set(methodName, (byType = new Map()));
    const candidates = module.byWord.get(words[0]) ?? symbolsContaining(module, words[0]);
    const methods = definedSymbols(candidates, (symbolName) => words.every((word) => symbolName.includes(word)) && isSwiftSymbol(symbolName));
    const typeEnd = new RegExp(`\\.${methodName}[(<]`);
    for (const symbol of methods) {
      const name = withoutOrigin((Swift.demangle(symbol.name) ?? "").replace(METHOD_PREFIXES, ""));
      const typeName = name.slice(0, Math.max(0, name.search(typeEnd)));
      const known = byType.get(typeName);
      if (known) known.push(symbol);
      else byType.set(typeName, [symbol]);
    }
  }
  return byType;
}

// Those of a type of the standard library aren't known by its name, and to demangle all of the 50,000 takes too long. So the callers that
// need only one method should name it.
function symbolsOfMethod(symbols: ModuleSymbols, typeName: string, methodName = ""): NamedAddress[] {
  const words = /^\w+$/.test(methodName) ? subwords(methodName) : [];
  if (words.some(({ length }) => length >= MIN_SEARCH_WORD_LENGTH)) return symbolsByType(symbols, methodName, words).get(typeName) ?? [];
  return definedSymbols(candidateSymbols(symbols, typeName), typeSymbolFilter(typeName));
}

// Scans the symbol table too: the bridge's member index (`enumerateMethods()`) only reads exports and initializers,
// which misses an app's `internal` and `private` methods. With `methodName`, it can leave out other methods.
export function findTypeMethods(module: Module, typeName: string, methodName?: string): SwiftMethodDetails[] {
  const cacheKey = `${module.path}:${typeName}:${methodName ?? ""}`;
  let methods = typeMethodsCache.get(cacheKey);
  if (!methods) typeMethodsCache.set(cacheKey, (methods = methodsIn(symbolsOfMethod(moduleSymbols(module), typeName, methodName), typeName)));
  return methods;
}

function methodsIn(symbols: readonly NamedAddress[], typeName: string): SwiftMethodDetails[] {
  // Exclude nested types and property accessors.
  const methodStart = /^[A-Za-z_]\w*(<.*>)?\(/;

  // Several can have one address, as the linker folds methods of the same machine code into one.
  const methods: SwiftMethodDetails[] = [];
  const methodsBySignature = new Set<string>();
  const initsBySymbol = new Map<string, SwiftMethodDetails>();
  const allocatingInits: { name: string; address: NativePointer; mangledName: string }[] = [];
  const dispatchThunks: { stripped: string; tail: string; address: NativePointer; mangledName: string; isStatic: boolean }[] = [];

  for (let i = 0; i < symbols.length; i++) {
    const symbol = symbols[i];
    const mangledName = symbol.name;
    const rawDemangled = Swift.demangle(mangledName);
    if (!rawDemangled) continue;
    const isDispatchThunk = DISPATCH_THUNK_PREFIX.test(rawDemangled);
    const demangled = isDispatchThunk ? rawDemangled.replace(DISPATCH_THUNK_PREFIX, "") : rawDemangled;
    const stripped = withoutStatic(demangled);
    const tail = memberTailOf(stripped, typeName);
    if (!tail || !methodStart.test(tail)) continue;
    const { address } = symbol;
    if (isDispatchThunk) {
      dispatchThunks.push({ stripped, tail, address, mangledName, isStatic: /^(?:static|class) /.test(demangled) });
      continue;
    }
    if (tail.startsWith("__allocating_init(")) {
      const normalized = stripped.replace("__allocating_init(", "init(");
      allocatingInits.push({ name: normalized, address, mangledName });
      continue;
    }
    const detail: SwiftMethodDetails = {
      name: stripped,
      address,
      mangledName,
      isStatic: /^(?:static|class) /.test(demangled),
    };
    methods.push(detail);
    methodsBySignature.add(stripped);
    if (tail.startsWith("init(")) initsBySymbol.set(mangledName, detail);
  }

  for (const alloc of allocatingInits) {
    // By their symbols, `...fC` and `...fc`, as the demangler writes the file of a private initializer only for `init`.
    const initSymbol = alloc.mangledName.replace(/C$/, "c");
    const init = initsBySymbol.get(initSymbol);
    if (init) {
      if (!init.allocatingAddress && !init.address.equals(alloc.address)) {
        init.allocatingAddress = alloc.address;
      }
    } else {
      const detail: SwiftMethodDetails = {
        name: alloc.name,
        address: alloc.address,
        mangledName: alloc.mangledName,
        isStatic: false,
      };
      methods.push(detail);
      methodsBySignature.add(alloc.name);
      initsBySymbol.set(initSymbol, detail);
    }
  }

  // Resilient classes in the dyld shared cache often strip internal method bodies and export only `Tj` dispatch thunks.
  for (const thunk of dispatchThunks) {
    const normalized = thunk.stripped.replace("__allocating_init(", "init(");
    if (methodsBySignature.has(normalized)) continue;
    methods.push({
      name: normalized,
      address: thunk.address,
      mangledName: thunk.mangledName,
      isStatic: thunk.tail.startsWith("__allocating_init(") ? false : thunk.isStatic,
      isDispatchThunk: true,
    });
    methodsBySignature.add(normalized);
  }

  return methods.map((method) => ({
    ...method,
    name: withoutOrigin(method.name),
    ...(isPrivateMethod(method.name) && { isPrivate: true }),
  }));
}

// The methods that a protocol has code for itself, in an extension. All other symbols of a protocol are thunks. With `onlyExported`, a
// library only has those that it exports for its users.
export function findProtocolCode(module: Module, protocolName: string, methodName?: string, onlyExported = false): SwiftMethodDetails[] {
  const methods =
    onlyExported && !isInApp(module.base)
      ? methodsIn(symbolsOfMethod(protocolExportsOf(module).code, protocolName, methodName), protocolName)
      : findTypeMethods(module, protocolName, methodName);
  return methods.filter(({ isDispatchThunk }) => !isDispatchThunk);
}

// The methods that a protocol declares, at the address of their requirement. A framework exports them for the apps that implement it.
export const findRequirements = (module: Module, protocolName: string): readonly SwiftMethodDetails[] =>
  protocolExportsOf(module).requirements.get(protocolName) ?? [];

const REQUIREMENT = /^method descriptor for (static )?((.+?)\.\w+(?:<.*?>)?\(.*)$/;

function protocolExportsOf(module: Module): ProtocolExports {
  let found = protocolExportsCache.get(module.path);
  if (!found) {
    const code: NamedAddress[] = [];
    const requirements: ProtocolExports["requirements"] = new Map();
    for (const symbol of module.enumerateExports()) {
      if (symbol.name.endsWith("Tq")) addRequirement(symbol, requirements);
      else if (symbol.type === "function" && PROTOCOL_EXTENSION.test(symbol.name)) code.push(symbol);
    }
    protocolExportsCache.set(module.path, (found = { code: toModuleSymbols(code), requirements }));
  }
  return found;
}

function addRequirement(symbol: NamedAddress, requirements: ProtocolExports["requirements"]): void {
  const mangledName = withoutSymbolPrefix(symbol.name);
  const [, prefix, name, protocol] = REQUIREMENT.exec(withoutOrigin(Swift.demangle(mangledName) ?? "")) ?? [];
  // That of a property.
  if (protocol === undefined) return;
  const requirement = { name, address: symbol.address.strip(), mangledName, isStatic: prefix !== undefined };
  const known = requirements.get(protocol);
  if (known) known.push(requirement);
  else requirements.set(protocol, [requirement]);
}

const WITNESS = /^protocol witness for (.*) in conformance /;

// The methods that a protocol declares. Only the symbols of its thunks have their names, or in an app those of the types that implement it.
export function findDeclaredMethods(module: Module, protocolName: string, implementingModules: readonly Module[]): SwiftMethodSignature[] {
  const names = new Set(findTypeMethods(module, protocolName).map(({ name }) => name));
  for (const other of implementingModules) {
    for (const { name } of symbolsOfMethod(moduleSymbols(other), protocolName)) {
      const declared = name.endsWith("TW") && WITNESS.exec(Swift.demangle(name) ?? "")?.[1];
      if (declared) names.add(withoutOrigin(withoutStatic(declared)));
    }
  }
  return [...names].flatMap((name) => parseSwiftMethodSignature(name) ?? []);
}

// Parsed once, as each hook of a type is compared with all methods of the type.
export function signatureOf(method: SwiftMethodDetails): SwiftMethodSignature | undefined {
  let parsed = signatures.get(method);
  if (!parsed) signatures.set(method, (parsed = { signature: parseSwiftMethodSignature(method.name) }));
  return parsed.signature;
}

// A type in the symbol of a method that isn't the only one with its name.
export function ambiguousTypeOf({ mangledName }: SwiftMethodDetails): string | undefined {
  const demangled = Swift.demangle(mangledName)!.replace(DISPATCH_THUNK_PREFIX, "");
  return typesWithOrigin(withoutStatic(demangled)).find((typeName) => {
    let isAmbiguous = ambiguousTypesCache.get(typeName);
    if (isAmbiguous === undefined) ambiguousTypesCache.set(typeName, (isAmbiguous = isAmbiguousTypeName(typeName)));
    return isAmbiguous;
  });
}

function findSymbolInApp(name: string): NativePointer | null {
  for (const module of moduleRegistry.modules()) {
    const address = isInApp(module.base) ? module.findSymbolByName(name) : null;
    if (address) return address;
  }
  return null;
}

// Falls back to the exports of all modules and the symbols of the app for extensions in another module.
export function findMethodBySymbol(module: Module, typeName: string, mangledName: string): SwiftMethodDetails | undefined {
  const symbol = withoutSymbolPrefix(mangledName);
  // Frida may include or omit the leading Mach-O '_' depending on the lookup API; check the Mach-O export trie first.
  const names = [symbol, `_${symbol}`];
  let address: NativePointer | null = null;
  for (const name of names) {
    address = module.findExportByName(name);
    if (address) break;
  }
  for (const name of names) {
    if (address) break;
    address = module.findSymbolByName(name);
  }
  for (const name of names) {
    if (address) break;
    address = Module.findGlobalExportByName(name) ?? findSymbolInApp(name);
  }
  if (!address) return undefined;

  const rawDemangled = Swift.demangle(symbol);
  if (!rawDemangled) return undefined;
  const demangled = rawDemangled.replace(DISPATCH_THUNK_PREFIX, "");
  const name = withoutStatic(demangled);
  if (memberTailOf(name, typeName) === undefined) return undefined;
  return { name: withoutOrigin(name), address: address.strip(), mangledName: symbol, isStatic: /^(?:static|class) /.test(demangled) };
}
