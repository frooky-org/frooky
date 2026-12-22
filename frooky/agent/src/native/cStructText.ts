import type { InputStructField, InputStructType, InputTypeDefinitions } from "../shared/inputParsing/inputStructTypes";
import { logger } from "../shared/logger";

const withoutComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");

function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if ("({[".includes(char)) depth++;
    else if (")}]".includes(char)) depth--;
    else if (char === separator && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  return [...parts, text.slice(start)];
}

function arrayLengths(name: string, suffix: string): string {
  return suffix.replace(/\[([^\]]*)\]/g, (_, length: string) => {
    const text = length.trim();
    if (text === "") return "[]";
    const number = /^(0[xX][0-9a-fA-F]+|\d+)[uUlL]*$/.exec(text)?.[1];
    if (number === undefined) throw Error(`the length '${text}' of the array '${name}' is not a number: replace it by its value`);
    return `[${/^0\d/.test(number) ? parseInt(number, 8) : Number(number)}]`;
  });
}

const QUALIFIERS_OF_A_POINTER = /\*\s*(?:(?:const|volatile|restrict|__restrict)\b\s*)+/g;
const FUNCTION_POINTER = /^[^()]*\(\s*\*\s*(\w+)\s*\)\s*\(.*\)$/s;
const FIRST_DECLARATOR = /^(.*?)([A-Za-z_]\w*)\s*((?:\[[^\]]*\]\s*)*)$/s;
const NEXT_DECLARATOR = /^([\s*]*)([A-Za-z_]\w*)\s*((?:\[[^\]]*\]\s*)*)$/s;

function fieldsOfDeclaration(declaration: string): InputStructField[] {
  const text = declaration
    .replace(QUALIFIERS_OF_A_POINTER, "*")
    .replace(/\b(?:restrict|__restrict)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.includes("{"))
    throw Error(`a struct or union is declared inside it ('${text.slice(0, 40)}...'): give it a name and an entry of its own in 'types'`);
  const callback = FUNCTION_POINTER.exec(text);
  if (callback) return [["void *", callback[1]]];
  if (text.includes(":"))
    throw Error(`'${text}' is a bit-field, which frooky can't decode: leave it out and give the next field an 'offset' in the 'fields' form`);
  const [first, ...others] = splitTopLevel(text, ",");
  const found = FIRST_DECLARATOR.exec(first.trim());
  const base = found?.[1].replace(/[\s*]+$/, "") ?? "";
  if (!found || base === "") throw Error(`'${text}' is no field with a type and a name`);
  const typeOf = (pointers: string, name: string, arrays: string): string => {
    const stars = pointers.replace(/\s/g, "");
    return `${base}${stars ? ` ${stars}` : ""}${arrayLengths(name, arrays)}`;
  };
  const fields: InputStructField[] = [[typeOf(found[1].slice(base.length), found[2], found[3]), found[2]]];
  for (const other of others) {
    const next = NEXT_DECLARATOR.exec(other.trim());
    if (!next) throw Error(`'${other.trim()}' in '${text}' is no field`);
    fields.push([typeOf(next[1], next[2], next[3]), next[2]]);
  }
  return fields;
}

// The fields of a struct written in C, e.g. `struct point { int x; int y; };` as copied from a header or a decompiler.
export function parseCStruct(text: string): InputStructType {
  const source = withoutComments(text);
  if (/__attribute__|__packed|__declspec|#\s*pragma/.test(source))
    throw Error("it has an attribute or a pragma, e.g. for a packed layout: write it with 'fields' and an 'offset' for each field");
  const open = source.indexOf("{");
  const close = source.lastIndexOf("}");
  if (open === -1 || close < open) throw Error("it has no '{ ... }' with the fields");
  if (/\bunion\s*\w*\s*$/.test(source.slice(0, open))) throw Error("it is a union, which frooky can't decode");
  if (/\benum\s*\w*\s*$/.test(source.slice(0, open))) throw Error("it is an enum: use the type of its values instead, e.g. 'int'");
  if (/^\s*#/m.test(source))
    throw Error("it has a line of the preprocessor ('#if', '#define', ...): keep only the fields that the app was built with");
  if (/\}[^{}]*;[^{}]*\{/.test(source.slice(open, close))) throw Error("it has more than one struct: give each one an entry of its own in 'types'");
  const fields = splitTopLevel(source.slice(open + 1, close), ";")
    .filter((declaration) => declaration.trim() !== "")
    .flatMap(fieldsOfDeclaration);
  if (fields.length === 0) throw Error("it has no fields");
  return { fields };
}

export function isCStructText(definition: unknown): definition is string {
  return typeof definition === "string" && definition.includes("{");
}

const parsedDefinitions = new WeakMap<object, InputTypeDefinitions>();

// The `types` of a hook file with every struct in its `fields` form. A struct that can't be parsed is left out, with a warning.
export function withParsedCStructs(types: Readonly<InputTypeDefinitions>): Readonly<InputTypeDefinitions> {
  if (!Object.values(types).some(isCStructText)) return types;
  let parsed = parsedDefinitions.get(types);
  if (!parsed) {
    parsed = {};
    for (const [name, definition] of Object.entries(types)) {
      if (!isCStructText(definition)) {
        parsed[name] = definition;
        continue;
      }
      try {
        parsed[name] = parseCStruct(definition);
      } catch (e) {
        logger.warn(`'${name}' of 'types' is not used, so a pointer to it is shown as an address: ${e instanceof Error ? e.message : e}`);
      }
    }
    parsedDefinitions.set(types, parsed);
  }
  return parsed;
}
