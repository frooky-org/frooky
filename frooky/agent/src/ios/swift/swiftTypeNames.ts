import { parseTypeExpr } from "frida-swift-bridge/abi";
import type { TypeExpr } from "frida-swift-bridge/abi";
import { parsedByBridge } from "./swiftBridgeWorkarounds";

// Generic parameters and their associated types, as the demangler names them: `A`, `B1`, `A.Element`, `Self`.
export const GENERIC_PARAMETER = /^(?:[A-Z]\d*|Self|τ_\d+_\d+|qd__)$/;

const EXTENSION_CONTEXT = /\(extension in (\w+)\):/g;

type NominalType = Extract<TypeExpr, { kind: "nominal" }>;

const parsedTypes = new Map<string, TypeExpr | null>();

// A hook asks for the same few type names again and again, so each is parsed once.
export function parseSwiftType(typeName: string): TypeExpr | null {
  let parsed = parsedTypes.get(typeName);
  if (parsed === undefined) {
    try {
      parsed = parsedByBridge(typeName, parseTypeExpr);
    } catch {
      parsed = null;
    }
    parsedTypes.set(typeName, parsed);
  }
  return parsed;
}

function nominal(name: string, args: TypeExpr[], text: string): NominalType {
  return { kind: "nominal", name, args, text };
}

// The type an Optional wraps, written as `T?`, `Swift.Optional<T>` or `Optional<T>`.
function wrappedType(type: TypeExpr): TypeExpr | undefined {
  if (type.kind === "optional") return type.wrapped;
  if (type.kind === "nominal" && type.name === "Optional" && type.args.length === 1) return type.args[0];
  return undefined;
}

export function withoutOptionalLayers(type: TypeExpr): TypeExpr {
  for (let wrapped = wrappedType(type); wrapped !== undefined; wrapped = wrappedType(type)) type = wrapped;
  return type;
}

export function unwrapOptionalTypeDeclaration(typeName: string): string | undefined {
  const type = parseSwiftType(typeName);
  return type ? wrappedType(type)?.text : undefined;
}

// Type aliases of Apple's documentation, which leave no trace in symbols.
const TYPE_ALIASES = new Map([
  ["TimeInterval", "Swift.Double"],
  ["Foundation.TimeInterval", "Swift.Double"],
]);

const VOID_NAMES = new Set(["Void", "Swift.Void"]);

// One spelling for what Swift lets a hook file write in several ways.
function canonical(type: TypeExpr): TypeExpr {
  switch (type.kind) {
    case "optional":
      return nominal("Swift.Optional", [type.wrapped], type.text);
    case "variadic":
      return nominal("Swift.Array", [type.element], type.text);
    case "existential":
      return type.members.length === 1 ? canonical(type.members[0]) : type;
    case "opaque":
      return type.constraint ? canonical(type.constraint) : type;
    case "nominal":
      if (type.args.length > 0) return type;
      if (VOID_NAMES.has(type.name)) return { kind: "tuple", elements: [], text: type.text };
      return TYPE_ALIASES.has(type.name) ? nominal(TYPE_ALIASES.get(type.name)!, [], type.text) : type;
    default:
      return type;
  }
}

// Demangled symbols qualify every nominal type with its module, so a type whose first name is a generic parameter is
// one or one of its associated types.
function isGenericParameter(type: TypeExpr): boolean {
  if (type.kind === "param") return true;
  if (type.kind === "member") return isGenericParameter(type.base);
  if (type.kind === "metatype") return isGenericParameter(type.instance);
  return type.kind === "nominal" && GENERIC_PARAMETER.test(type.name.split(".", 1)[0]);
}

// Swift imports a C type by its prefix as a nested type, e.g. NSDataBase64DecodingOptions as NSData.Base64DecodingOptions,
// and Foundation aliases that, e.g. Data.Base64DecodingOptions. Demangled symbols keep the C name, `__C.<name>`, and
// aliases leave no trace in them, so the names in Apple's documentation are matched by this naming rule.
function matchesImportedCName(declared: string[], actual: string[]): boolean {
  if (actual.length !== 2 || actual[0] !== "__C") return false;
  const cName = actual[1];
  for (let start = 0; start < declared.length - 1; start++) {
    const joined = declared.slice(start).join("");
    if (cName === joined || cName === `NS${joined}`) return true;
  }
  return false;
}

// The bridge lists the generic arguments of all types of a nested name together, so those of the declared type are
// looked for as a run in those of the symbol.
function matchesGenericArguments(declared: TypeExpr[], actual: TypeExpr[]): boolean {
  if (declared.length === 0) return true;
  for (let start = 0; start + declared.length <= actual.length; start++) {
    if (declared.every((arg, i) => matches(arg, actual[start + i]))) return true;
  }
  return false;
}

function matchesNominal(declared: NominalType, actual: NominalType): boolean {
  const declaredNames = declared.name.replace(EXTENSION_CONTEXT, "").split(".");
  const actualNames = actual.name.replace(EXTENSION_CONTEXT, "").split(".");
  if (declared.args.length === 0 && matchesImportedCName(declaredNames, actualNames)) return true;
  const offset = actualNames.length - declaredNames.length;
  if (offset < 0 || !declaredNames.every((name, i) => name === actualNames[offset + i])) return false;
  return matchesGenericArguments(declared.args, actual.args);
}

function matches(declaredType: TypeExpr, actualType: TypeExpr): boolean {
  const actual = canonical(actualType);
  if (isGenericParameter(actual)) return true;
  const declared = canonical(declaredType);
  if (declared.kind === "nominal" && actual.kind === "nominal") return matchesNominal(declared, actual);
  if (declared.kind === "tuple" && actual.kind === "tuple") {
    return (
      declared.elements.length === actual.elements.length &&
      declared.elements.every((element, i) => {
        const other = actual.elements[i];
        return (element.label === null || other.label === null || element.label === other.label) && matches(element.type, other.type);
      })
    );
  }
  if (declared.kind === "function" && actual.kind === "function") {
    return (
      declared.params.length === actual.params.length &&
      declared.params.every((param, i) => matches(param.type, actual.params[i].type)) &&
      matches(declared.result, actual.result)
    );
  }
  if (declared.kind === "existential" && actual.kind === "existential") {
    return (
      declared.members.length === actual.members.length && declared.members.every((member) => actual.members.some((other) => matches(member, other)))
    );
  }
  if (declared.kind === "metatype" && actual.kind === "metatype") return matches(declared.instance, actual.instance);
  return declared.kind === actual.kind && withoutSpaces(declared.text) === withoutSpaces(actual.text);
}

function withoutSpaces(text: string): string {
  return text.replace(/\s+/g, "");
}

// Whether a declared type names the type of a demangled symbol, e.g. `[Int]` for `Swift.Array<Swift.Int>` or
// `Credentials` for `MyApp.Credentials`. A generic parameter of the symbol matches every type.
export function matchesSwiftType(declaredType: string, symbolType: string): boolean {
  const declared = parseSwiftType(declaredType);
  const actual = parseSwiftType(symbolType);
  if (!declared || !actual) return withoutSpaces(declaredType) === withoutSpaces(symbolType);
  return matches(declared, actual);
}
