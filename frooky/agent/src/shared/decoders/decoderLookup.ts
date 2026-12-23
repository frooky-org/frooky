import { logger } from "../logger";
import { describeTypedValue, logTypeName } from "../logTypeName";
import type { Decodable } from "./decodable";
import { withType } from "./decodedValue";
import { MissingCountError, SliceError } from "./decoderArgs";
import { decoderParts } from "./decoderChoice";
import { decoderFactory } from "./decoders";
import type { Author, Decode, DecoderContext, InheritedLimits, OwnSettings, Registry, ValueLookup, ValueSettings } from "./decoderTypes";
import type { DecoderChoice } from "../frookySettings";
import { elementsDecoder } from "./elementsDecoder";
import type { MembersOptions } from "./membersDecoder";
import { decodersByRules } from "./rules";
import type { ValueReader } from "./valueReader";

// About the type `owner` or, without it, about this one value.
type Source = { author: Author; owner?: string; settings: ValueSettings };
type Candidate<T> = { name: string; decode: Decode<T>; showsType: boolean };

const loggedChoices = new Set<string>();

function logChoice(message: string): void {
  if (!logger.isEnabled("info") || loggedChoices.has(message)) return;
  loggedChoices.add(message);
  logger.info(message);
}

function onlyReadsFields(decoder: NonNullable<ValueSettings["decoder"]>): boolean {
  const { name, options } = decoderParts(decoder);
  return name === "hashCode" || name === "field" || (name === "fields" && !(options as MembersOptions | undefined)?.getters);
}

// Decides how a value and the values in it are decoded: docs/decoder-resolution.md.
export class DecoderLookup<T> implements ValueLookup<T> {
  readonly reader: ValueReader<T>;
  readonly declaringClass?: string;
  private readonly warnings = new Set<string>();

  constructor(
    private readonly decodable: Decodable,
    reader: ValueReader<T>,
    private readonly registry: Registry,
  ) {
    this.reader = reader;
    this.declaringClass = decodable.declaringClass;
  }

  decoderOf(declared: string | undefined, own: OwnSettings, around: InheritedLimits): Decode<T> {
    const { reader } = this;
    const runtimeTypeOf = reader.runtimeType?.(declared);
    if (!runtimeTypeOf) {
      const decode = this.decoderOfType(declared!, declared, own, around);
      return (value, slice) => (reader.isNull(value, declared) ? null : decode(value, slice));
    }
    const decoders = new Map<string, Decode<T>>();
    return (value, slice) => {
      if (reader.isNull(value, declared)) return declared === undefined ? withType("null", null) : null;
      const type = runtimeTypeOf(value);
      let decode = decoders.get(type);
      if (!decode) decoders.set(type, (decode = this.decoderOfType(type, declared, own, around)));
      return decode(reader.opened ? reader.opened(value) : value, slice);
    };
  }

  // For the keys of a map: they are names, so nothing in the hook file changes how they are shown.
  withoutHookFile(): DecoderLookup<T> {
    return new DecoderLookup({ ...this.decodable, settingsByType: undefined }, this.reader, this.registry);
  }

  // What the hook file says about this value and then about its types, then what frooky knows about both.
  sourcesOf(type: string, declared: string | undefined, own: OwnSettings): Source[] {
    const types = this.reader.typeNames(type, declared);
    const { hookFile, registry } = own;
    const aboutValue = { hookFile, registry: this.reader.isRedefined?.(type) ? undefined : registry };
    const saidBy = (author: Author, aboutType: (name: string) => ValueSettings | undefined): Source[] =>
      [{ author, settings: aboutValue[author] }, ...types.map((owner) => ({ author, owner, settings: aboutType(owner) }))].filter(
        (source): source is Source => source.settings !== undefined,
      );
    return [
      ...saidBy("hookFile", (name) => this.typeInHookFile(name)),
      ...saidBy("registry", (name) => this.registry.settingsOf(name)).map((source) => this.withoutAppCode(source, type)),
    ];
  }

  // Only of this type, not of one that it extends or stands for.
  typeInHookFile(type: string): ValueSettings | undefined {
    const name = this.nameInHookFile(type);
    return name === undefined ? undefined : this.decodable.settingsByType![name];
  }

  describe(type: string): string {
    const { type: declared, name } = this.decodable;
    const value = describeTypedValue(declared, name);
    const shown = this.shownType(type);
    return type === declared || shown === this.reader.classNamedBy?.(declared) ? value : `${logTypeName(shown)} in ${value}`;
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

  private shownType(type: string): string {
    return this.reader.shownType?.(type) ?? type;
  }

  // As `types` of the hook file has it, e.g. `NSData` for `NSData *`.
  private nameInHookFile(type: string): string | undefined {
    const { settingsByType = {} } = this.decodable;
    const { reader } = this;
    const name = reader.nameInHookFile ? reader.nameInHookFile(type, Object.keys(settingsByType)) : type;
    return name !== undefined && Object.hasOwn(settingsByType, name) ? name : undefined;
  }

  private decoderOfType(type: string, declared: string | undefined, own: OwnSettings, around: InheritedLimits): Decode<T> {
    const sources = this.sourcesOf(type, declared, own);
    const settings: InheritedLimits & ValueSettings = Object.assign({}, around, ...sources.map((source) => source.settings).reverse());
    const candidates = this.decodersThatFit(this.contextOf(type, settings), declared, sources);
    const decoders = [candidates.next().value!];
    return (value, slice = settings.slice) => {
      for (let i = 0; ; i++) {
        const { name, decode, showsType } = (decoders[i] ??= candidates.next().value!);
        try {
          const shown = decode(value, slice);
          if (shown === undefined) continue;
          return showsType ? withType(this.shownType(type), shown) : shown;
        } catch (e) {
          if (e instanceof SliceError) {
            this.warnOnce(`The 'slice' of ${this.describe(type)} can't be used`, e);
            return showsType ? withType(this.shownType(type), null) : null;
          }
          this.warnOnce(`Decoder '${name}' failed on ${this.describe(type)}`, e);
        }
      }
    };
  }

  // The closest first. Each is only created if the ones before it don't work.
  private *decodersThatFit(context: DecoderContext<T>, declared: string | undefined, sources: Source[]): Generator<Candidate<T>, undefined> {
    const { type } = context;
    const hasOtherType = type !== declared && (declared === undefined || this.reader.classNamedBy?.(declared) === undefined);
    for (const { author, owner, settings } of sources) {
      if (!settings.decoder) continue;
      const { name } = decoderParts(settings.decoder);
      const { decode, problem } = this.create(settings.decoder, { ...context, author, owner: owner ?? type });
      if (!decode) {
        this.warnOnce(`Decoder '${name}' doesn't fit ${this.describe(type)}`, problem);
        continue;
      }
      if (owner !== undefined) {
        const source = author === "registry" ? `known by frooky: ${logTypeName(owner)}` : `'types' of the hook file: ${this.nameInHookFile(owner)}`;
        this.logChoiceOf(type, name, source);
      }
      // A decoder that is chosen for this one value says alone what it looks like.
      yield { name, decode, showsType: hasOtherType && (owner !== undefined || declared === undefined) };
    }
    for (const { view, decode } of decodersByRules(context)) {
      this.logChoiceOf(type, view);
      yield { name: view, decode, showsType: hasOtherType };
    }
    yield { name: "null", decode: () => null, showsType: hasOtherType };
  }

  private contextOf(type: string, settings: InheritedLimits & ValueSettings): DecoderContext<T> {
    return { type, author: "registry", owner: type, settings, content: this.reader.content(type, settings), lookup: this };
  }

  // The decoder of the value or, if it only fits those, of its elements.
  private create(decoder: DecoderChoice, context: DecoderContext<T>): { decode?: Decode<T>; problem?: unknown } {
    const factory = decoderFactory(decoder, this.registry);
    if (!factory) return { problem: "hooks of this language don't have it" };
    const { options } = decoderParts(decoder);
    let problem: unknown;
    try {
      const decode = factory({ ...context, options });
      if (decode) return { decode };
    } catch (e) {
      problem = e;
    }
    const { shows, elementType } = context.content;
    // The elements of a class of the app, which is shown by its fields, need code of the app.
    if (shows === "fields") return { problem };
    // What fits an object is only known when its class is.
    if (elementType !== undefined && !this.reader.runtimeType?.(elementType)) {
      const ofElement = this.create(decoder, { ...this.contextOf(elementType, { ...context.settings, slice: undefined }), author: context.author });
      if (!ofElement.decode) return { problem: ofElement.problem ?? problem };
    }
    return { decode: elementsDecoder(context, { [context.author]: { decoder } }), problem };
  }

  // Only a hook file can choose a decoder that runs code of the app.
  private withoutAppCode(source: Source, type: string): Source {
    const { owner = type, settings } = source;
    if (!settings.decoder || onlyReadsFields(settings.decoder) || !this.reader.runsAppCode?.(type, owner)) return source;
    const { decoder: _, ...limits } = settings;
    return { ...source, settings: limits };
  }

  // The default of a type that is only declared, e.g. of an `int`, says nothing new.
  private logChoiceOf(type: string, decoder: string, reason = "default"): void {
    if (reason === "default" && !this.reader.runtimeType?.(type)) return;
    logChoice(`Decoder for ${logTypeName(this.shownType(type))}: ${decoder} (${reason})`);
  }
}
