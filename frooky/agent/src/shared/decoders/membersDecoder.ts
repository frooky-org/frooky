import { logger } from "../logger";
import { compileNamePattern } from "../namePattern";
import type { TypedValue } from "./decodedValue";
import type { Decode, DecoderContext, DecoderFactory, ValueSettings } from "./decoderTypes";
import { innerLimits } from "./elementsDecoder";
import { expansionLimit } from "./recursiveDecoder";
import type { Member } from "./valueReader";
import { Placeholder } from "./valueReader";

// `token`, `[token, name]`, `[token, { settings }]` or `[token, name, { settings }]`, like a parameter.
export type MemberChoice = string | readonly [name: string, ...rest: (string | ValueSettings)[]];

export interface MembersOptions {
  fields?: readonly MemberChoice[];
  getters?: readonly MemberChoice[];
}

const MAX_NAMES_IN_MESSAGE = 20;

function matching(members: Member<any>[], name: string): Member<any>[] {
  if (!name.includes("*")) return members.filter((member) => member.name === name);
  const pattern = compileNamePattern(name);
  return members.filter((member) => !member.onlyByFullName && pattern.test(member.name));
}

function describeMissing(kind: string, name: string, members: Member<any>[]): string {
  const names = members.slice(0, MAX_NAMES_IN_MESSAGE).map((member) => member.name);
  if (members.length > names.length) names.push("...");
  return `no ${kind} '${name}'${names.length > 0 ? `, only ${names.join(", ")}` : ""}`;
}

// Of an object whose fields nobody has chosen: most of the empty ones only say that the class has them.
export const allSetFields = (context: DecoderContext<any>): Decode<any> => membersDecoder(context, { fields: ["*"] }, true);

// The first choice that names a member wins, so `[[getIV, { settings }], "get*"]` gives one getter other settings.
export function membersDecoder(context: DecoderContext<any>, { fields = [], getters = [] }: MembersOptions, withoutNull = false): Decode<any> {
  const { type, author, owner, settings, lookup } = context;
  const { reader } = lookup;
  const shown = new Map<string, { label: string; read: (object: unknown) => unknown }>();
  const missing: string[] = [];

  const readerOf = (member: Member<any>, chosen: ValueSettings | undefined) => {
    const own = chosen ? { ...member.settings, [author]: { ...member.settings?.[author], ...chosen } } : (member.settings ?? {});
    let decode: Decode<any> | undefined;
    return (object: unknown) => {
      const value = member.read(object);
      if (value instanceof Placeholder) return value.text;
      if (reader.isSame?.(object, value)) return null; // E.g. the `cause` of an exception without one.
      decode ??= (member.lookup ?? lookup).decoderOf(member.type, own, innerLimits(settings));
      return decode(value, member.slice?.(object));
    };
  };
  const add = (kind: "field" | "getter", choices: readonly MemberChoice[], membersOf: (type: string) => Member<any>[]) => {
    if (choices.length === 0) return;
    const ofOwner = membersOf(owner);
    const members = ofOwner.length > 0 ? ofOwner : membersOf(type);
    for (const choice of choices) {
      const [name, ...rest] = typeof choice === "string" ? [choice] : choice;
      const label = rest.find((item) => typeof item === "string");
      const chosen = rest.find((item) => typeof item === "object");
      const found = matching(members, name);
      if (found.length === 0) missing.push(describeMissing(kind, name, members));
      for (const member of found) {
        if (!shown.has(member.name)) shown.set(member.name, { label: label ?? member.label ?? member.name, read: readerOf(member, chosen) });
      }
    }
  };
  add("field", fields, (name) => reader.fields(name));
  add("getter", getters, (name) => reader.getters?.(name) ?? []);
  if (shown.size === 0) throw new Error(`it has ${missing.join(" and ")}`);
  // Not every version of the platform has all members of a type that frooky knows.
  if (missing.length > 0 && author === "hookFile") lookup.warnOnce(`${lookup.describe(type)} has ${missing.join(" and ")}`);

  const members = [...shown.values()];
  const readAll = (object: unknown) => {
    const values: Record<string, unknown> = {};
    const errors: unknown[] = [];
    for (const { label, read } of members) {
      try {
        values[label] = read(object);
      } catch (e) {
        logger.debug(`'${label}' of ${lookup.describe(type)} can't be read: ${e}`);
        errors.push(e);
        values[label] = null;
      }
    }
    if (errors.length === members.length) throw errors[0];
    if (withoutNull) {
      const set = Object.entries(values).filter(([, value]) => value !== null);
      return set.length > 0 ? Object.fromEntries(set) : undefined;
    }
    return values;
  };
  return (object) => expansionLimit(settings) ?? (reader.freeingReferences ? reader.freeingReferences(() => readAll(object)) : readAll(object));
}

// Shows the value of one field in place of the object, e.g. the list that a read-only view of it wraps.
export const fieldDecoder: DecoderFactory = ({ options, owner, settings, lookup }) => {
  const { reader } = lookup;
  const field = reader.fields(owner).find(({ name }) => name === options);
  if (!field) return undefined;
  const decode = lookup.decoderOf(undefined, {}, settings);
  const read = (object: unknown) => (decode(field.read(object)) as TypedValue).value;
  return (object) => (reader.freeingReferences ? reader.freeingReferences(() => read(object)) : read(object));
};
