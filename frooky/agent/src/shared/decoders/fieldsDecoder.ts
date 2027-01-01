import { logger } from "../logger";
import { addEntry } from "../utils";
import { BaseDecoder } from "./baseDecoder";
import type { Decode, DecodeSettings, DecoderContext, Member, ValueSettings } from "./framework/decoderTypes";
import { Placeholder } from "./framework/decoderTypes";
import { expansionLimit } from "./framework/expansionLimit";
import { innerLimits } from "./framework/innerValue";
import type { MemberChoice, MembersOptions } from "./framework/memberChoice";
import { describeMissing, listOf, matching } from "./framework/memberChoice";
import type { BaseValueConverter } from "./framework/valueConverter";

type ShownMember = { label: string; member: Member<any>; read: (object: unknown) => unknown };
const ALL: MembersOptions = { fields: ["*"] };

// An object or a struct by its fields.
export class FieldsDecoder extends BaseDecoder {
  static override readonly decoderName: string = "fields";
  override readonly returnsEventValue = true;
  private readonly members: ShownMember[] | undefined;
  private readonly innerSettings: DecodeSettings;
  // Leaves out the members that are null. If all are, returns `{}` or leaves the object to the next decoder.
  private readonly withoutNull: boolean;
  private readonly canBeEmpty: boolean;

  constructor(context: DecoderContext<any>) {
    super(context);
    const { origin, settings } = context;
    const options = context.options as MembersOptions | undefined;
    this.innerSettings = innerLimits(settings);
    // Most of the empty fields only say that the class has them.
    this.withoutNull = origin !== "hookFile" && this.leavesOutNull();
    this.canBeEmpty = origin === "hookFile" || (origin === "registry" && options !== undefined);
    if (origin !== "rules") {
      this.members = this.chosenMembers(options ?? ALL);
      return;
    }
    const levels = this.levelsLeft();
    if (levels === undefined) return;
    if (levels === Infinity) [this.withoutNull, this.canBeEmpty] = [false, true];
    else this.innerSettings = { ...this.innerSettings, objectLevelsLeft: levels - 1 };
    this.members = this.chosenMembers(ALL);
  }

  override fits(): boolean {
    return this.members !== undefined;
  }

  decode(object: unknown, settings: DecodeSettings): unknown {
    return expansionLimit(settings) ?? this.context.resolver.freeingReferences(() => this.readAll(object));
  }

  protected leavesOutNull(): boolean {
    return true;
  }

  // How many levels of objects the rules decode by their fields, or undefined if not this one.
  private levelsLeft(): number | undefined {
    const { settings, resolver, converter } = this.context;
    const limits = resolver.objectLimits(this.type);
    // A struct in an object isn't a level of its own.
    const levels = limits.levels === Infinity ? Infinity : (settings.objectLevelsLeft ?? limits.levels);
    if (levels <= 0 && converter.can("reference")) return undefined;
    const fields = converter.fields();
    // An object with many fields, e.g. a view, is one that the app works with, not data.
    const hasMany = fields.filter(({ isUndecodable }) => !isUndecodable).length > limits.fields;
    return fields.length === 0 || hasMany ? undefined : levels;
  }

  // The first choice that names a member wins, so `[[getIV, { settings }], "get*"]` gives one method other settings.
  private chosenMembers({ fields = [], call = [] }: MembersOptions): ShownMember[] {
    const { origin, forType, resolver } = this.context;
    const shown = new Map<string, ShownMember>();
    const missing: string[] = [];
    const ofForType = forType === this.type ? this.converter : resolver.converterOf(forType, {});
    const add = (kind: "field" | "method", choices: readonly MemberChoice[], membersOf: (converter: BaseValueConverter<any>) => Member<any>[]) => {
      if (choices.length === 0) return;
      const known = membersOf(ofForType);
      const members = known.length > 0 ? known : membersOf(this.converter);
      for (const choice of choices) {
        const [name, ...rest] = typeof choice === "string" ? [choice] : choice;
        const label = rest.find((item) => typeof item === "string");
        const chosen = rest.find((item) => typeof item === "object");
        let found = matching(members, name);
        if (found.length === 0 && kind === "method" && !name.includes("*")) found = [this.converter.methodNamed(name) ?? []].flat();
        if (found.length === 0) missing.push(describeMissing(kind, name, members));
        for (const member of found) {
          const key = `${kind} ${member.name}`;
          // The hook file finds a value under the name that it has written.
          const shownAs =
            member.hiddenName && name !== member.name ? member.name : (label ?? (origin === "registry" ? member.label : undefined) ?? member.name);
          if (!shown.has(key)) shown.set(key, { label: shownAs, member, read: this.readerOf(member, chosen) });
        }
      }
    };
    add("field", listOf(fields), (converter) => converter.fields());
    add("method", listOf(call), (converter) => converter.methods());
    if (shown.size === 0) throw new Error(`it has ${missing.join(" and ")}`);
    // Not every version of the platform has all members of a type that frooky knows.
    if (missing.length > 0 && origin === "hookFile") resolver.warnOnce(`${resolver.describe(this.type)} has ${missing.join(" and ")}`);
    // A field and a method can have the same name, of which the first one is decoded.
    return [...shown.values()].filter(({ label }, i, all) => all.findIndex((other) => other.label === label) === i);
  }

  private readerOf(member: Member<any>, chosen: ValueSettings | undefined): (object: unknown) => unknown {
    const { origin, resolver } = this.context;
    const known = member.settings?.[origin];
    const own = chosen ? { ...member.settings, [origin]: known ? { ...known, ...chosen } : chosen } : (member.settings ?? {});
    const isItself = resolver.isItself(this.type, member.type);
    let decode: Decode<any> | undefined;
    return (object) => {
      const value = member.read(object);
      if (value instanceof Placeholder) return value.text;
      if (isItself?.(object, value)) return null;
      decode ??= (member.resolver ?? resolver).decoderOf(member.type, own, this.innerSettings);
      return decode(value, member.slice?.(object));
    };
  }

  private readAll(object: unknown): Record<string, unknown> | undefined {
    const values: Record<string, unknown> = {};
    const errors: unknown[] = [];
    let isEmpty = !this.canBeEmpty;
    for (const { label, member, read } of this.members!) {
      if (member.isAvailable && !member.isAvailable(object)) continue;
      let value: unknown = null;
      try {
        value = read(object);
      } catch (e) {
        if (logger.isEnabled("debug")) logger.debug(`'${label}' of ${this.context.resolver.describe(this.type)} can't be read: ${e}`);
        errors.push(e);
      }
      if (this.withoutNull && value === null) continue;
      isEmpty = false;
      // An assignment to `__proto__` would set the prototype.
      if (label === "__proto__") addEntry(values, label, value);
      else values[label] = value;
    }
    if (this.members!.length > 0 && errors.length === this.members!.length) throw errors[0];
    return isEmpty ? undefined : values;
  }
}

// An object by what its methods return, with its fields if the options have both.
export class CallDecoder extends FieldsDecoder {
  static override readonly decoderName: string = "call";

  protected override leavesOutNull(): boolean {
    return false;
  }
}
