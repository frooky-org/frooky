import { logger } from "../logger";
import { describeTypedValue, logTypeName } from "../logTypeName";
import type { Decoder } from "./baseDecoder";
import type { Constants, ConstantSet } from "./constantNames";
import type { Decodable } from "./decodable";
import { ObjectId, withType } from "./decodedValue";
import { MissingCountError, SliceError } from "./decoderArgs";
import { decoderParts } from "./decoderChoice";
import { decoderFactory } from "./decoders";
import type { Decode, DecoderContext, DecoderFactory, InheritedLimits, Member, OwnSettings, TypeEntry, ValueSettings } from "./decoderTypes";
import type { DecoderChoice } from "../frookySettings";
import { elementsDecoder } from "./elementsDecoder";
import { MAX_ITEMS_PER_VALUE } from "./expansionLimit";
import type { MembersOptions } from "./membersDecoder";
import { ValueDecoder } from "./valueDecoder";

// About the type `forType` or, without it, about this one value.
type Source = { origin: "hookFile" | "registry"; forType?: string; settings: ValueSettings };
type Candidate<T> = { name: string; decode: Decode<T>; showsType: boolean };

const loggedChoices = new Set<string>();

function logChoice(message: string): void {
  if (!logger.isEnabled("info") || loggedChoices.has(message)) return;
  loggedChoices.add(message);
  logger.info(message);
}

function onlyReadsFields(decoder: NonNullable<ValueSettings["decoder"]>): boolean {
  const { name, options } = decoderParts(decoder);
  return name === "objectId" || name === "field" || (name === "fields" && !(options as MembersOptions | undefined)?.call);
}

// Of an object that is shown by its fields without a decoder, see `objectLimits()`.
export const OBJECT_LIMITS = { fields: 50, levels: 2 };

// Decides how a value and the values in it are decoded: docs/decoder-resolution.md. The class of each language says what is
// special about its values.
export abstract class BaseDecoderResolver<T> {
  private readonly warnings = new Set<string>();

  // Those that a hook file can name, next to the decoders that all languages have.
  readonly decoders: Readonly<Record<string, DecoderFactory>> = {};

  constructor(readonly decodable: Decodable) {}

  resolveDecoder(): Decoder<T> {
    return new ValueDecoder(this);
  }

  decoderOf(declared: string | undefined, own: OwnSettings, around: InheritedLimits): Decode<T> {
    const runtimeTypeOf = this.runtimeType(declared);
    if (!runtimeTypeOf) {
      const decode = this.decoderOfType(declared!, declared, own, around);
      return this.canBeNull(declared!) ? (value, slice) => (this.isNull(value) ? null : decode(value, slice)) : decode;
    }
    const decoders = new Map<string, Decode<T>>();
    return (value, slice) => {
      if (this.isNull(value)) return declared === undefined ? withType("null", null) : null;
      const type = runtimeTypeOf(value);
      let decode = decoders.get(type);
      if (!decode) decoders.set(type, (decode = this.decoderOfType(type, declared, own, around)));
      return decode(this.opened(value), slice);
    };
  }

  // For the keys of a map: they are names, so nothing in the hook file changes how they are shown.
  withoutHookFile(): BaseDecoderResolver<T> {
    return this.copyWith({ ...this.decodable, settingsByType: undefined });
  }

  // What the hook file says about this value and then about its types, then what frooky knows about both.
  sourcesOf(type: string, declared: string | undefined, own: OwnSettings): Source[] {
    const types = this.typeNames(type, declared);
    const { hookFile, registry } = own;
    const aboutValue = { hookFile, registry: this.isRedefined(type) ? undefined : registry };
    const saidBy = (origin: Source["origin"], aboutType: (name: string) => ValueSettings | undefined): Source[] =>
      [{ origin, settings: aboutValue[origin] }, ...types.map((forType) => ({ origin, forType, settings: aboutType(forType) }))].filter(
        (source): source is Source => source.settings !== undefined,
      );
    return [
      ...saidBy("hookFile", (name) => this.typeInHookFile(name)),
      ...saidBy("registry", (name) => this.settingsOf(name)).map((source) => this.withoutAppCode(source, type)),
    ];
  }

  // Only of this type, not of one that it extends or stands for.
  typeInHookFile(type: string): ValueSettings | undefined {
    const name = this.keyInHookFile(type);
    return name === undefined ? undefined : this.decodable.settingsByType![name];
  }

  // The decoder that shows a value of this type if it works, or undefined if the hook file chooses one.
  protected defaultDecoderOf(type: string): string | undefined {
    const { type: declared, settings } = this.decodable;
    const sources = this.sourcesOf(type, declared, {});
    if (settings.decoder || sources.some(({ origin, settings }) => origin === "hookFile" && settings.decoder)) return undefined;
    return this.decodersThatFit(this.contextOf(type, settings, declared), declared, sources, false).next().value!.name;
  }

  describe(type: string): string {
    const { type: declared, name } = this.decodable;
    const value = describeTypedValue(declared, name);
    return type === declared || this.isNamedBy(declared, type) ? value : `${logTypeName(this.shownType(type))} in ${value}`;
  }

  warnOnce(message: string, error?: unknown): void {
    const text = error === undefined ? message : `${message}: ${error}`;
    if (error instanceof MissingCountError || this.warnings.has(message)) {
      logger.debug(text);
      return;
    }
    this.warnings.add(message);
    logger.warn(text);
  }

  // As `types` of the hook file has it, e.g. `NSData` for `NSData *`.
  private keyInHookFile(type: string): string | undefined {
    const { settingsByType = {} } = this.decodable;
    const name = this.nameInHookFile(type, Object.keys(settingsByType));
    return name !== undefined && Object.hasOwn(settingsByType, name) ? name : undefined;
  }

  private decoderOfType(type: string, declared: string | undefined, own: OwnSettings, around: InheritedLimits): Decode<T> {
    const sources = this.sourcesOf(type, declared, own);
    const settings: InheritedLimits & ValueSettings = Object.assign({}, around, ...sources.map((source) => source.settings).reverse());
    settings.maxItems = Math.min(settings.maxItems, MAX_ITEMS_PER_VALUE);
    const context = this.contextOf(type, settings, declared);
    const candidates = this.decodersThatFit(context, declared, sources);
    const withId = settings.objectId ? this.idAdder(context, own.hookFile?.objectId === true) : undefined;
    const decoders = [candidates.next().value!];
    const shownType = this.shownType(type);
    return (value, slice = settings.slice) => {
      for (let i = 0; ; i++) {
        const { name, decode, showsType } = (decoders[i] ??= candidates.next().value!);
        try {
          const shown = decode(value, slice);
          if (shown === undefined) continue;
          const identified = withId ? withId(value, shown, name) : shown;
          return showsType ? withType(shownType, identified) : identified;
        } catch (e) {
          if (e instanceof SliceError) {
            this.warnOnce(`The 'slice' of ${this.describe(type)} can't be used`, e);
            return showsType ? withType(shownType, null) : null;
          }
          this.warnOnce(`Decoder '${name}' failed on ${this.describe(type)}`, e);
        }
      }
    };
  }

  // Only a value that was asked for by itself warns: a setting of the file is also for values that have no id.
  private idAdder({ type, entry: { identity } }: DecoderContext<T>, isOwnSetting: boolean) {
    const warn = (error?: unknown) => {
      if (isOwnSetting) this.warnOnce(`${this.describe(type)} has no 'objectId'`, error);
    };
    if (!identity) warn("it is no object");
    return (value: T, shown: unknown, decoder: string): unknown => {
      if (!identity || shown instanceof ObjectId) return shown;
      try {
        const id = identity(value);
        // An address or `Session@75da55a` says nothing more than the class and the id.
        if (id instanceof ObjectId) return decoder === "reference" ? id : new ObjectId(shown, id.objectId);
        warn();
      } catch (e) {
        warn(e);
      }
      return shown;
    };
  }

  // The closest first. Each is only created if the ones before it don't work.
  private *decodersThatFit(
    context: DecoderContext<T>,
    declared: string | undefined,
    sources: Source[],
    isLogged = true,
  ): Generator<Candidate<T>, undefined> {
    const { type } = context;
    const hasOtherType = type !== declared && (declared === undefined || !this.isNamedBy(declared, type));
    for (const { origin, forType, settings } of sources) {
      if (!settings.decoder) continue;
      const { name } = decoderParts(settings.decoder);
      const { decode, problem } = this.create(settings.decoder, { ...context, origin, forType: forType ?? type });
      if (!decode) {
        this.warnOnce(`Decoder '${name}' doesn't fit ${this.describe(type)}`, problem);
        continue;
      }
      if (forType !== undefined && isLogged) {
        const source =
          origin === "registry" ? `known by frooky: ${logTypeName(forType)}` : `'types' of the hook file: ${this.keyInHookFile(forType)}`;
        this.logChoiceOf(type, name, source);
      }
      // A decoder that is chosen for this one value says alone what it looks like.
      yield { name, decode, showsType: hasOtherType && (forType !== undefined || declared === undefined) };
    }
    // What a rule gives comes first, and the others are for a value that can't be shown like that.
    const { decoder: first = "reference" } = this.ruleFor(type, context.settings);
    for (const decoder of new Set<DecoderChoice>([first, "fields", "reference"])) {
      const { name, options } = decoderParts(decoder);
      const decode = decoderFactory(decoder, this.decoders)!({ ...context, origin: "rules", options });
      if (!decode) continue;
      if (isLogged) this.logChoiceOf(type, name);
      yield { name, decode, showsType: hasOtherType };
    }
    yield { name: "null", decode: () => null, showsType: hasOtherType };
  }

  private contextOf(type: string, settings: InheritedLimits & ValueSettings, declared?: string): DecoderContext<T> {
    return { type, origin: "registry", forType: type, settings, entry: this.entryOf(type, settings, declared), resolver: this };
  }

  // What the registry and the rules say about a type together. The closest wins, for each setting and function on its own.
  entryOf(type: string, settings: InheritedLimits & ValueSettings, declared?: string): TypeEntry<T> {
    const known = this.sourcesOf(type, declared, {}).filter(({ origin }) => origin === "registry");
    return Object.assign({}, this.ruleFor(type, settings), ...known.map((source) => source.settings).reverse());
  }

  // The decoder of the value or, if it only fits those, of its elements.
  private create(decoder: DecoderChoice, context: DecoderContext<T>): { decode?: Decode<T>; problem?: unknown } {
    const factory = decoderFactory(decoder, this.decoders);
    if (!factory) return { problem: "hooks of this language don't have it" };
    const { options } = decoderParts(decoder);
    let problem: unknown;
    try {
      const decode = factory({ ...context, options });
      if (decode) return { decode };
    } catch (e) {
      problem = e;
    }
    const { decoder: known, elementType } = context.entry;
    // The elements of a class of the app, which is shown by its fields, need code of the app.
    if (known === "fields") return { problem };
    // What fits an object is only known when its class is.
    if (elementType !== undefined && !this.runtimeType(elementType)) {
      const ofElement = this.create(decoder, { ...this.contextOf(elementType, { ...context.settings, slice: undefined }), origin: context.origin });
      if (!ofElement.decode) return { problem: ofElement.problem ?? problem };
    }
    return { decode: elementsDecoder(context, { [context.origin]: { decoder } }), problem };
  }

  // Only a hook file can choose a decoder that runs code of the app, or an entry for exactly this class, which is only in a build
  // that somebody makes for this app.
  private withoutAppCode(source: Source, type: string): Source {
    const { forType = type, settings } = source;
    if (!settings.decoder || source.forType === type || onlyReadsFields(settings.decoder) || !this.runsAppCode(type, forType)) return source;
    const { decoder: _, ...limits } = settings;
    return { ...source, settings: limits };
  }

  // The default of a type that is only declared, e.g. of an `int`, says nothing new.
  private logChoiceOf(type: string, decoder: string, reason = "default"): void {
    if (reason === "default" && !this.runtimeType(type)) return;
    logChoice(`Decoder for ${logTypeName(this.shownType(type))}: ${decoder} (${reason})`);
  }

  // From here on: what each language says about its values.

  abstract isNull(value: T): boolean;
  // Undefined if only the declaration says what a value is, as in C.
  abstract runtimeType(declared: string | undefined): ((value: T) => string) | undefined;
  // The closest first: the type itself, then what it extends, implements or stands for.
  abstract typeNames(type: string, declared?: string): string[];
  // The entry of the registry for exactly this type, not for one that it extends or stands for.
  abstract settingsOf(type: string): TypeEntry<T> | undefined;
  // What the rules of the language say about a type, whether it has an entry or not.
  abstract ruleFor(type: string, settings: InheritedLimits & ValueSettings): TypeEntry<T>;
  abstract fields(type: string): Member<T>[];
  protected abstract copyWith(decodable: Decodable): BaseDecoderResolver<T>;

  // Whether `isNull` can be true for a value of this type. A number of C can be 0, which isn't null.
  canBeNull(_type: string): boolean {
    return true;
  }
  // Those without arguments that `call` can call. A list in the hook file can also name one that isn't in this list, if only
  // some are, e.g. the properties of an Objective-C class.
  methods(_type: string): Member<T>[] {
    return [];
  }
  methodNamed(_type: string, _name: string): Member<T> | undefined {
    return undefined;
  }
  // The value itself, if it is in an object that says its type at runtime.
  opened(value: T): T {
    return value;
  }
  // How an event names a type at runtime, e.g. NSString for a private subclass of it.
  shownType(type: string): string {
    return type;
  }
  // Whether the declared type says what the value is as well as its type at runtime, so that an event doesn't name that one.
  isNamedBy(_declared: string, _type: string): boolean {
    return false;
  }
  // Which of the names in `types` of the hook file means this type.
  nameInHookFile(type: string, _names: readonly string[]): string | undefined {
    return type;
  }
  // Whether the hook file describes this type in another way than frooky, so that what frooky says about one value of it is wrong.
  isRedefined(_type: string): boolean {
    return false;
  }
  runsAppCode(_type: string, _declaredBy: string): boolean {
    return false;
  }
  // Tells whether a member of this type holds the object itself, e.g. the `cause` of an exception without one. Undefined if none can.
  isItself(_type: string, _memberType: string): ((object: T, value: T) => boolean) | undefined {
    return undefined;
  }
  // Without a type those of every type, as a filter doesn't know the one of e.g. the elements of a list.
  namedConstants(_options: unknown, _type?: string, _asBits?: boolean): Constants | undefined {
    return undefined;
  }
  // For `constant` and `bitmask` with the name of constants, e.g. `openFlags`.
  systemConstants(name: string): ConstantSet {
    throw new Error(`only values of C can have the constants '${name}'`);
  }
  isSliceable(_type: string): boolean {
    return false;
  }
  endsAtTerminator(_type: string, _decoder: string | undefined): boolean {
    return false;
  }
  // An object with more fields, or in more objects than `levels`, isn't shown by its fields without a decoder.
  objectLimits(_type: string): { fields: number; levels: number } {
    return OBJECT_LIMITS;
  }
  freeingReferences<R>(read: () => R): R {
    return read();
  }
}
