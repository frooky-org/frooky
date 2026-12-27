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
  if (!name.includes("*")) return members.filter((member) => member.name === name);
  const pattern = compileNamePattern(name);
  return members.filter((member) => !member.onlyByFullName && pattern.test(member.name));
}

export function describeMissing(kind: string, name: string, members: Member<any>[]): string {
  const names = members.slice(0, MAX_NAMES_IN_MESSAGE).map((member) => member.name);
  if (members.length > names.length) names.push("...");
  const what = kind === "method" ? `method '${name}' without arguments` : `${kind} '${name}'`;
  return `no ${what}${names.length > 0 ? `, only ${names.join(", ")}` : ""}`;
}
