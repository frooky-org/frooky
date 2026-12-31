import { parseSwiftSignature } from "frida-swift-bridge/abi";
import { compileNamePattern } from "../../shared/namePattern";
import { parsedByBridge } from "./swiftBridgeWorkarounds";

export type SwiftMethodSignature = {
  methodName: string;
  argLabels: string[];
  argTypeNames: string[];
  retTypeName: string;
  isAsync?: boolean;
  throws?: boolean;
  // Of `throws(E)`.
  thrownTypeName?: string;
};

// Swift 5 ($s/_$s), Swift 4.2 ($S), and Swift 4 (_T0) mangled symbols.
const MANGLED_SYMBOL = /^_?(\$[sS]|_T0)[A-Za-z0-9_$]+$/;
const INOUT = /^inout /;

export function isMangledSwiftSymbol(name: string): boolean {
  return MANGLED_SYMBOL.test(name.trim());
}

export function withoutSymbolPrefix(symbol: string): string {
  const trimmed = symbol.trim();
  return trimmed.startsWith("_$") ? trimmed.slice(1) : trimmed;
}

export function isInout(typeName: string): boolean {
  return INOUT.test(typeName);
}

export function withoutInout(typeName: string): string {
  return typeName.replace(INOUT, "");
}

export function returnsVoid(signature: SwiftMethodSignature): boolean {
  return ["()", "void", "Swift.Void", "Swift.()"].includes(signature.retTypeName);
}

// Whether two functions take and return values of the same types, whatever their names and labels are.
export function takesSameValues(a: SwiftMethodSignature, b: SwiftMethodSignature): boolean {
  const [valuesOfA, valuesOfB] = [a, b].map(({ methodName: _, argLabels: _labels, ...values }) => JSON.stringify(values));
  return valuesOfA === valuesOfB;
}

export function matchesSwiftMethodDeclaration(signature: Pick<SwiftMethodSignature, "methodName" | "argLabels">, declaration: string): boolean {
  const match = /^\s*([A-Za-z_*][\w*]*)\s*(?:\((.*)\))?\s*$/.exec(declaration);
  if (!match) return false;
  const [, name, labelList] = match;
  if (!(name.includes("*") ? compileNamePattern(name).test(signature.methodName) : name === signature.methodName)) return false;
  if (labelList === undefined) return true;
  if (labelList !== "" && !labelList.endsWith(":")) return false;
  const declaredLabels = labelList === "" ? [] : labelList.split(":").slice(0, -1);
  return (
    declaredLabels.length === signature.argLabels.length &&
    declaredLabels.every((label, i) => (label === "_" ? "" : label) === signature.argLabels[i])
  );
}

// Fallback name match for demangled symbols whose signature cannot be parsed.
export function matchesSwiftMethodName(demangledSymbol: string, declaration: string): boolean {
  const methodName = /\.([A-Za-z_]\w*)(?:<[^(]*>)?\(/.exec(demangledSymbol)?.[1];
  return methodName !== undefined && matchesSwiftMethodDeclaration({ methodName, argLabels: [] }, declaration.replace(/\(.*\)\s*$/, ""));
}

// Ownership modifiers do not affect argument register placement, so only `inout` stays in the type of an argument.
export function parseSwiftMethodSignature(demangledSymbol: string): SwiftMethodSignature | undefined {
  const parsed = parsedByBridge(demangledSymbol, parseSwiftSignature);
  if (parsed?.kind !== "function" || parsed.accessor) return undefined;
  return {
    methodName: parsed.name,
    argLabels: parsed.argLabels.map((label) => label ?? ""),
    argTypeNames: parsed.params.map(({ convention, type }) => (convention === "inout" ? `inout ${type.text}` : type.text)),
    retTypeName: parsed.returnTypeName ?? "()",
    ...(parsed.async && { isAsync: true }),
    ...(parsed.throws && { throws: true }),
    ...(parsed.thrownType && { thrownTypeName: parsed.thrownType.text }),
  };
}

export function withoutStatic(demangledSymbol: string): string {
  return demangledSymbol.replace(/^(?:static|class) /, "");
}

// The names as the bridge and the runtime write them: without the file of a private name and the module of an extension.
export function withoutOrigin(demangledName: string): string {
  return demangledName.replace(/\(extension in \w+\):|\(in _[0-9A-F]+\)\./g, "").replace(/\(([^\s()]+) in _[0-9A-F]+\)/g, "$1");
}

// `private` and `fileprivate`, e.g. `MyApp.Safe.(unlock in _0123...)(with: Swift.String) -> ()`.
export const isPrivateMethod = (demangledSymbol: string): boolean => /\.\([A-Za-z_]\w* in _[0-9A-F]+\)(?:<[^(]*>)?\(/.test(demangledSymbol);

const namesIn = (parsed: unknown): string[] =>
  parsed === null || typeof parsed !== "object"
    ? []
    : Object.entries(parsed).flatMap(([key, value]) => (key === "name" ? [String(value)] : namesIn(value)));

// The types in a symbol that are private or in an extension, by their names without this.
export function typesWithOrigin(demangledSymbol: string): string[] {
  if (withoutOrigin(demangledSymbol) === demangledSymbol) return [];
  const parsed = parsedByBridge(demangledSymbol, parseSwiftSignature);
  if (parsed?.kind !== "function") return [];
  const names = [parsed.context, ...namesIn([parsed.params, parsed.result])];
  return names.filter((name) => withoutOrigin(name) !== name).map(withoutOrigin);
}
