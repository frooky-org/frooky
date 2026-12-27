import { logger } from "../logger";
import { compileNamePattern } from "../namePattern";
import { addEntry } from "../utils";
import { TypedValue } from "./decodedValue";
import type { Decode, DecoderContext, DecoderFactory, Member, ValueSettings } from "./decoderTypes";
import { Placeholder } from "./decoderTypes";
import { innerLimits } from "./elementsDecoder";
import { expansionLimit } from "./expansionLimit";

// `token`, `[token, name]`, `[token, { settings }]` or `[token, name, { settings }]`, like a parameter.
export type MemberChoice = string | readonly [name: string, ...rest: (string | ValueSettings)[]];

type MemberChoices = string | readonly MemberChoice[];

export interface MembersOptions {
  fields?: MemberChoices;
  call?: MemberChoices;
}

const listOf = (choices: MemberChoices): readonly MemberChoice[] => (typeof choices === "string" ? [choices] : choices);

const MAX_NAMES_IN_MESSAGE = 20;

function matching(members: Member<any>[], name: string): Member<any>[] {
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

// `withoutNull` leaves out the members that are null. If all are, `canBeEmpty` shows `{}`, otherwise the next decoder is used.
type NullMembers = { withoutNull?: boolean; canBeEmpty?: boolean };

// The first choice that names a member wins, so `[[getIV, { settings }], "get*"]` gives one method other settings.
export function membersDecoder(
  context: DecoderContext<any>,
  { fields = [], call = [] }: MembersOptions,
  { withoutNull = false, canBeEmpty = true }: NullMembers = {},
): Decode<any> {
  const { type, origin, forType, settings, resolver } = context;
  const shown = new Map<string, { label: string; member: Member<any>; read: (object: unknown) => unknown }>();
  const missing: string[] = [];

  const readOf = (member: Member<any>, chosen: ValueSettings | undefined) => {
    const own = chosen ? { ...member.settings, [origin]: { ...member.settings?.[origin], ...chosen } } : (member.settings ?? {});
    const isItself = resolver.isItself(type, member.type);
    let decode: Decode<any> | undefined;
    return (object: unknown) => {
      const value = member.read(object);
      if (value instanceof Placeholder) return value.text;
      if (isItself?.(object, value)) return null;
      decode ??= (member.resolver ?? resolver).decoderOf(member.type, own, innerLimits(settings));
      return decode(value, member.slice?.(object));
    };
  };
  const add = (
    kind: "field" | "method",
    choices: MemberChoices,
    membersOf: (type: string) => Member<any>[],
    memberNamed?: (type: string, name: string) => Member<any> | undefined,
  ) => {
    if (choices.length === 0) return;
    const ofForType = membersOf(forType);
    const members = ofForType.length > 0 ? ofForType : membersOf(type);
    for (const choice of listOf(choices)) {
      const [name, ...rest] = typeof choice === "string" ? [choice] : choice;
      const label = rest.find((item) => typeof item === "string");
      const chosen = rest.find((item) => typeof item === "object");
      let found = matching(members, name);
      if (found.length === 0 && !name.includes("*")) found = [memberNamed?.(type, name) ?? []].flat();
      if (found.length === 0) missing.push(describeMissing(kind, name, members));
      for (const member of found) {
        const key = `${kind} ${member.name}`;
        // The hook file finds a value under the name that it has written.
        const shownAs = label ?? (origin === "registry" ? member.label : undefined) ?? member.name;
        if (!shown.has(key)) shown.set(key, { label: shownAs, member, read: readOf(member, chosen) });
      }
    }
  };
  add("field", fields, (name) => resolver.fields(name));
  add(
    "method",
    call,
    (name) => resolver.methods(name),
    (name, method) => resolver.methodNamed(name, method),
  );
  if (shown.size === 0) throw new Error(`it has ${missing.join(" and ")}`);
  // Not every version of the platform has all members of a type that frooky knows.
  if (missing.length > 0 && origin === "hookFile") resolver.warnOnce(`${resolver.describe(type)} has ${missing.join(" and ")}`);

  // A field and a method can have the same name, of which the first one is shown.
  const members = [...shown.values()].filter(({ label }, i, all) => all.findIndex((other) => other.label === label) === i);
  const readAll = (object: unknown) => {
    const values: Record<string, unknown> = {};
    const errors: unknown[] = [];
    let isEmpty = !canBeEmpty;
    for (const { label, member, read } of members) {
      if (member.isAvailable && !member.isAvailable(object)) continue;
      let value: unknown = null;
      try {
        value = read(object);
      } catch (e) {
        if (logger.isEnabled("debug")) logger.debug(`'${label}' of ${resolver.describe(type)} can't be read: ${e}`);
        errors.push(e);
      }
      if (withoutNull && value === null) continue;
      isEmpty = false;
      // An assignment to `__proto__` would set the prototype.
      if (label === "__proto__") addEntry(values, label, value);
      else values[label] = value;
    }
    if (members.length > 0 && errors.length === members.length) throw errors[0];
    return isEmpty ? undefined : values;
  };
  return (object) => expansionLimit(settings) ?? resolver.freeingReferences(() => readAll(object));
}

export const fieldsDecoder: DecoderFactory = (context) => {
  const { type, origin, options, settings, resolver, entry } = context;
  const all = { fields: ["*"] };
  if (origin === "hookFile") return membersDecoder(context, options ?? all);
  // Most of the empty fields only say that the class has them.
  if (origin === "registry") return membersDecoder(context, options ?? all, { withoutNull: true, canBeEmpty: options !== undefined });

  const limits = resolver.objectLimits(type);
  // A struct in an object isn't a level of its own.
  const levels = limits.levels === Infinity ? Infinity : (settings.objectLevelsLeft ?? limits.levels);
  if (levels <= 0 && entry.reference) return undefined;
  const count = resolver.fields(type).length;
  // An object with many fields, e.g. a view, is one that the app works with, not data.
  if (count === 0 || count > limits.fields) return undefined;
  if (levels === Infinity) return membersDecoder(context, all);
  return membersDecoder({ ...context, settings: { ...settings, objectLevelsLeft: levels - 1 } }, all, { withoutNull: true, canBeEmpty: false });
};

// Shows the value of one field in place of the object, e.g. the list that a read-only view of it wraps.
export const fieldDecoder: DecoderFactory = ({ options, forType, settings, resolver }) => {
  const field = resolver.fields(forType).find(({ name }) => name === options);
  if (!field) return undefined;
  const decode = resolver.decoderOf(field.type, {}, settings);
  return (object) =>
    resolver.freeingReferences(() => {
      const shown = decode(field.read(object));
      return shown instanceof TypedValue ? shown.value : shown;
    });
};
