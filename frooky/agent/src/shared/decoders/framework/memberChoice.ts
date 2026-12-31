import { compileNamePattern } from "../../namePattern";
import type { Member, ValueSettings } from "./decoderTypes";

// `token`, `[token, name]`, `[token, { settings }]` or `[token, name, { settings }]`, like a parameter.
export type MemberChoice = string | readonly [name: string, ...rest: (string | ValueSettings)[]];

type MemberChoices = string | readonly MemberChoice[];

export interface MembersOptions {
  fields?: MemberChoices;
  call?: MemberChoices;
}

export const listOf = (choices: MemberChoices): readonly MemberChoice[] => (typeof choices === "string" ? [choices] : choices);

const MAX_NAMES_IN_MESSAGE = 20;

export function matching(members: Member<any>[], name: string): Member<any>[] {
  if (!name.includes("*")) return members.filter((member) => member.name === name || member.hiddenName === name);
  const pattern = compileNamePattern(name);
  return members.filter((member) => !member.onlyByFullName && pattern.test(member.hiddenName ?? member.name));
}

type Named = { name: string; hiddenName?: string };

// A class can declare a field that a superclass has too, which is common in an obfuscated app. The object has both. The fields of
// each class, those of the object itself first.
export function withClassOfHiddenFields<TField extends Named>(classes: [className: string, fields: TField[]][]): TField[][] {
  const names = new Set<string>();
  return classes.map(([className, fields]) => {
    const shown = fields.map((field) => (names.has(field.name) ? { ...field, name: `${className}.${field.name}`, hiddenName: field.name } : field));
    for (const { name } of fields) names.add(name);
    return shown;
  });
}

export function describeMissing(kind: string, name: string, members: Member<any>[]): string {
  const names = members.slice(0, MAX_NAMES_IN_MESSAGE).map((member) => member.name);
  if (members.length > names.length) names.push("...");
  const what = kind === "method" ? `method '${name}' without arguments` : `${kind} '${name}'`;
  return `no ${what}${names.length > 0 ? `, only ${names.join(", ")}` : ""}`;
}
