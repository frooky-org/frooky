import { logger } from "../../logger";
import { describeTypedValue, logTypeName } from "../../logTypeName";
import type { DecoderChoice } from "../../frookySettings";
import { BaseDecoder } from "../baseDecoder";
import type { Constants, ConstantSet } from "./constantNames";
import type { Decodable } from "./decodable";
import { ObjectId, withType } from "./decodedValue";
import type { DecoderArgValues } from "./decoderArgs";
import { CallSlice, MissingCountError, MissingLengthError, SliceError } from "./decoderArgs";
import { decoderName, decoderParts } from "./decoderChoice";
import { SHARED_DECODERS } from "./decoders.generated";
import type {
  Decode,
  DecoderClass,
  DecoderClasses,
  DecoderContext,
  DecodeSettings,
  InheritedLimits,
  OwnSettings,
  SettingsOrigin,
  TypeRule,
  ValueSettings,
} from "./decoderTypes";
import { ElementsDecoder } from "../elementsDecoder";
import { HIGHEST_LIMITS } from "./expansionLimit";
import type { MembersOptions } from "./memberChoice";
import type { CountIn, ResolvedDecoder } from "./decoderChain";
import { DecoderChain } from "./decoderChain";
import type { BaseValueConverter } from "./valueConverter";

// About the type `forType` or, without it, about this one value.
type Source = { origin: "hookFile" | "registry"; forType?: string; settings: ValueSettings };
type Candidate<T> = { name: string; decode: (value: T, settings: DecodeSettings) => unknown; showsType: boolean };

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

// The closest source wins, and what none of them says is as for the value around it.
function settingsFrom(sources: readonly Source[], around: InheritedLimits): InheritedLimits & ValueSettings {
  const settings: InheritedLimits & ValueSettings = Object.assign({}, around, ...sources.map((source) => source.settings).reverse());
  const { levelsLeft = HIGHEST_LIMITS.maxDepth, countedDepths = [] } = around;
  const withDepth = sources.map((source) => source.settings).filter(({ maxDepth }) => maxDepth !== undefined);
  // A type can contain itself, e.g. a node of a list. Its `maxDepth` counts from the first one, or it would never end.
  if (countedDepths.includes(withDepth[0])) settings.maxDepth = around.maxDepth;
  settings.countedDepths = [...new Set([...countedDepths, ...withDepth])];
  settings.maxDepth = Math.min(settings.maxDepth, levelsLeft);
  for (const limit of ["maxItems", "maxLength", "maxBytesRead"] as const) settings[limit] = Math.min(settings[limit], HIGHEST_LIMITS[limit]);
  return settings;
}

// The decoders of all languages need nothing around decode(), which matters for the elements of a list.
function decodeOf(decoder: BaseDecoder): Candidate<any>["decode"] {
  if (decoder.returnsEventValue && decoder.run === BaseDecoder.prototype.run) return decoder.decode.bind(decoder);
  return (value, settings) => decoder.run(value, settings);
}

function nth<V>(values: Iterable<V>, index: number): V | undefined {
  for (const value of values) if (index-- === 0) return value;
  return undefined;
}

const decodersByName = new WeakMap<DecoderClasses, Map<string | undefined, DecoderClass>>();

function decoderNamed(name: string, ofLanguage: DecoderClasses): DecoderClass | undefined {
  let byName = decodersByName.get(ofLanguage);
  if (!byName) {
    // Those of the language replace the ones that all languages have.
    byName = new Map([SHARED_DECODERS, ofLanguage].flatMap(Object.values<DecoderClass>).map((decoder) => [decoder.decoderName, decoder]));
    decodersByName.set(ofLanguage, byName);
  }
  return byName.get(name);
}

// Of the parameters and return values with a simple type, see `decoderOfValue()`. Undefined for a type that can't be shared.
const sharedDecoders = new WeakMap<object, Map<string, Decode<any> | undefined>>();

// Of an object that is decoded by its fields without a decoder, see `objectLimits()`.
export const OBJECT_LIMITS = { fields: 50, levels: 2 };

// Decides how a value and the values in it are decoded: docs/decoders/README.md#how-frooky-chooses-a-decoder. The class of each language says what is
// special about its values.
export abstract class BaseDecoderResolver<T> {
  private readonly warnings = new Set<string>();

  // Those of the language, next to the decoders that all languages have.
  protected readonly decoders: DecoderClasses = {};

  constructor(readonly decodable: Decodable) {}

  resolveDecoder(): ResolvedDecoder<T> {
    return new DecoderChain(this);
  }

  // Of a parameter or a return value. Numbers, texts, bytes and addresses of one type share a decoder if the hook file says nothing about
  // them, as creating one takes longer than looking it up.
  decoderOfValue(own: OwnSettings, limits: InheritedLimits): Decode<T> {
    const { type } = this.decodable;
    const create = () => this.decoderOf(type, own, limits);
    if (!this.hasOnlyDefaults()) return create();
    let shared = sharedDecoders.get(this.registry);
    if (!shared) sharedDecoders.set(this.registry, (shared = new Map()));
    const key = `${type} ${Object.values(limits).join()}`;
    if (!shared.has(key)) shared.set(key, this.isSimple(type, limits) ? create() : undefined);
    return shared.get(key) ?? create();
  }

  // Whether the hook file says nothing about this value.
  protected hasOnlyDefaults(): boolean {
    const { types, settingsByType, settings } = this.decodable;
    return [types, settingsByType, settings.ownLimits, settings.decoder, settings.slice].every((said) => said === undefined);
  }

  // A value that has other values in it isn't simple: its decoder remembers what it has looked up for them, which is only right or fast
  // for one parameter.
  private isSimple(type: string, limits: InheritedLimits): boolean {
    const decoder = this.runtimeType(type) ? undefined : this.defaultDecoder(type, limits, type);
    return decoder !== undefined && this.classOf(decoder)?.isShared === true;
  }

  // What frooky knows about types, as two languages can have different types of one name.
  protected get registry(): object {
    return this.decoders;
  }

  decoderOf(declared: string | undefined, own: OwnSettings, around: InheritedLimits): Decode<T> {
    const runtimeTypeOf = this.runtimeType(declared);
    if (!runtimeTypeOf) {
      const decode = this.decoderOfType(declared!, declared, own, around);
      return this.canBeNull(declared!) ? (value, slice, owner) => (this.isNull(value) ? null : decode(value, slice, owner)) : decode;
    }
    const decoders = new Map<string, Decode<T>>();
    return (value, slice, owner) => {
      if (this.isNull(value)) return declared === undefined ? withType("null", null) : null;
      const type = runtimeTypeOf(value);
      let decode = decoders.get(type);
      if (!decode) decoders.set(type, (decode = this.decoderOfType(type, declared, own, around)));
      return decode(this.opened(value), slice, owner);
    };
  }

  // For the keys of a map: they are names, so nothing in the hook file changes how they are decoded.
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

  // The decoder of a value of this type if it works, or undefined if the hook file chooses one.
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
    const settings = settingsFrom(sources, around);
    const { slice: ownSlice, ...limits } = settings;
    const context = { ...this.contextOf(type, settings, declared), own: own.hookFile };
    // Not one generator for all calls: to create a decoder can let another thread run that needs the same one.
    const createDecoder = (index: number) => nth(this.decodersThatFit(context, declared, sources), index)!;
    const withId = settings.objectId ? this.idAdder(context, own.hookFile?.objectId === true) : undefined;
    const decoders = [createDecoder(0)];
    const shownType = this.shownType(type);
    // A `slice` with numbers is the same object in every call.
    let lastSlice: DecoderArgValues | undefined;
    let slicedLimits: DecodeSettings = limits;
    return (value, slice = ownSlice, owner: BaseDecoderResolver<T> = this) => {
      if (slice !== lastSlice) {
        lastSlice = slice;
        slicedLimits = slice ? { ...limits, slice: new CallSlice(slice) } : limits;
      }
      const decodeSettings = slicedLimits;
      for (let i = 0; ; i++) {
        const { name, decode, showsType } = (decoders[i] ??= createDecoder(i));
        try {
          const shown = decode(value, decodeSettings);
          if (shown === undefined) continue;
          const identified = withId ? withId(value, shown, name) : shown;
          return showsType ? withType(shownType, identified) : identified;
        } catch (e) {
          if (e instanceof SliceError) {
            owner.warnOnce(`The 'slice' of ${owner.describe(type)} can't be used`, e);
            return showsType ? withType(shownType, null) : null;
          }
          owner.warnOnce(`Decoder '${name}' failed on ${owner.describe(type)}`, e);
        }
      }
    };
  }

  // Only a value that was asked for by itself warns: a setting of the file is also for values that have no id.
  private idAdder({ type, converter }: DecoderContext<T>, isOwnSetting: boolean) {
    const hasId = converter.can("identity");
    const warn = (error?: unknown) => {
      if (isOwnSetting) this.warnOnce(`${this.describe(type)} has no 'objectId'`, error);
    };
    if (!hasId) warn("it is no object");
    return (value: T, shown: unknown, decoder: string): unknown => {
      if (!hasId || shown instanceof ObjectId) return shown;
      try {
        const id = converter.toObjectId(value);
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
    // What a rule gives comes first, and the others are for a value that can't be decoded like that.
    for (const choice of new Set<DecoderChoice>([this.ruleFor(type, context.settings).decoder ?? "reference", "fields", "reference"])) {
      const { name, options } = decoderParts(choice);
      const decoder = new (this.classOf(choice)!)({ ...context, origin: "rules", options });
      if (!decoder.fits()) continue;
      if (isLogged) this.logChoiceOf(type, name);
      yield { name, decode: decodeOf(decoder), showsType: hasOtherType };
    }
    yield { name: "null", decode: () => null, showsType: hasOtherType };
  }

  private contextOf(type: string, settings: InheritedLimits & ValueSettings, declared?: string): DecoderContext<T> {
    return {
      type,
      origin: "registry",
      forType: type,
      settings,
      converter: this.converterOf(type, settings, declared),
      defaultDecoder: () => decoderName(this.defaultDecoder(type, settings, declared)),
      resolver: this,
    };
  }

  // What the registry says about a type and those that it extends, or else the rules.
  defaultDecoder(type: string, settings: InheritedLimits & ValueSettings, declared?: string): DecoderChoice | undefined {
    const known = this.sourcesOf(type, declared, {}).find(({ origin, settings }) => origin === "registry" && settings.decoder);
    return known?.settings.decoder ?? this.ruleFor(type, settings).decoder;
  }

  private classOf(choice: DecoderChoice): DecoderClass | undefined {
    const { name, decoderClass } = decoderParts(choice);
    return decoderClass ?? decoderNamed(name, this.decoders);
  }

  // The decoder of the value or, if it only fits those, of its elements.
  private create(choice: DecoderChoice, context: DecoderContext<T>): { decode?: Candidate<T>["decode"]; problem?: unknown } {
    const Decoder = this.classOf(choice);
    if (!Decoder) return { problem: "hooks of this language don't have it" };
    const { options } = decoderParts(choice);
    let problem: unknown;
    try {
      const decoder = new Decoder({ ...context, options });
      if (decoder.fits()) return { decode: decodeOf(decoder) };
    } catch (e) {
      if (e instanceof MissingLengthError) return { problem: e };
      problem = e;
    }
    // The elements of a class of the app, which is decoded by its fields, need code of the app.
    if (context.defaultDecoder() === "fields") return { problem };
    const { elementType } = context.converter;
    // What fits an object is only known when its class is.
    if (elementType !== undefined && !this.runtimeType(elementType)) {
      const ofElement = this.create(choice, { ...this.contextOf(elementType, { ...context.settings, slice: undefined }), origin: context.origin });
      if (!ofElement.decode) return { problem: ofElement.problem ?? problem };
    }
    const elements = new ElementsDecoder(context, { [context.origin]: { decoder: choice } });
    return elements.fits() ? { decode: decodeOf(elements), problem } : { problem };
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
  abstract typeNames(type: string, declared?: string): readonly string[];
  // What frooky knows about exactly this type, not about one that it extends or stands for.
  abstract settingsOf(type: string): ValueSettings | undefined;
  // What the rules of the language say about a type, whether frooky knows it by name or not.
  protected abstract ruleFor(type: string, settings: ValueSettings): TypeRule<T>;
  // Reads the values of a type. Its `slice` says whether a pointer has a length.
  abstract converterOf(type: string, settings: ValueSettings, declared?: string): BaseValueConverter<T>;
  protected abstract copyWith(decodable: Decodable): BaseDecoderResolver<T>;

  // Whether `isNull` can be true for a value of this type. A number of C can be 0, which isn't null.
  canBeNull(_type: string): boolean {
    return true;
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
  namedConstants(_options: unknown, _type?: string, _asBits?: boolean, _origin?: SettingsOrigin): Constants | undefined {
    return undefined;
  }
  // For `constant` and `bitmask` with the name of constants, e.g. `openFlags`.
  systemConstants(name: string): ConstantSet {
    throw new Error(`only values of C can have the constants '${name}'`);
  }
  isSliceable(_type: string): boolean {
    return false;
  }
  // If only the value says its type, the call shows whether it is an integer.
  countIn(type: string): CountIn | undefined {
    return this.runtimeType(type) || this.converterOf(type, {}).can("bitCount") ? "value" : undefined;
  }
  endsAtTerminator(_type: string, _decoder: string | undefined): boolean {
    return false;
  }
  // An object with more fields, or in more objects than `levels`, isn't decoded by its fields without a decoder.
  objectLimits(_type: string): { fields: number; levels: number } {
    return OBJECT_LIMITS;
  }
  // A value that a decoder has got from Frida's bridge itself, e.g. a wrapper of a Java object, with the type to decode it as.
  objectOfBridge(_value: object): { value: T; type?: string } | undefined {
    return undefined;
  }
  freeingReferences<R>(read: () => R): R {
    return read();
  }
}
