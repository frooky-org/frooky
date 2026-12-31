import type { DecoderChoice } from "../../frookySettings";
import type { BaseDecoderResolver } from "./baseDecoderResolver";
import type { Constants } from "./constantNames";
import { constantsForFilter } from "./constantNames";
import type { DecodedValue } from "./decodedValue";
import { decodedValueOf } from "./decodedValue";
import type { DecoderArgValues } from "./decoderArgs";
import { decoderName } from "./decoderChoice";
import type { Decode, OwnSettings } from "./decoderTypes";

// What decodes a parameter or a return value in a hook: the decoder that was chosen for it, and the next ones if it fails.
export interface ResolvedDecoder<T> {
  // For log messages.
  readonly decoderName: string;
  readonly declaredType: string;
  // Whether a `slice` can select a part of the value.
  readonly isSliceable: boolean;
  // Text that ends at a terminator without a length, which C APIs also ask for with a negative length.
  readonly isTerminatedText: boolean;
  // How the value says the number of elements for the `slice` of another one, or undefined if it can't.
  readonly countIn: CountIn | undefined;
  // A filter can use the values of these instead of their names.
  readonly filterConstants: Constants | undefined;
  decode(value: T, slice?: DecoderArgValues): DecodedValue;
}

// Of an integer, or of a pointer to one.
export type CountIn = "value" | "pointee";

export class DecoderChain<T> implements ResolvedDecoder<T> {
  readonly declaredType: string;
  private readonly own: OwnSettings;
  private readonly decodeValue: Decode<T>;
  private name?: string;

  constructor(private readonly resolver: BaseDecoderResolver<T>) {
    const { type, origin = "hookFile", settings } = resolver.decodable;
    const { ownLimits, decoder, slice, maxDepth, maxItems, maxLength, maxBytesRead, byteFormat, objectId } = settings;
    this.declaredType = type;
    this.own = { [origin]: { ...ownLimits, ...(decoder && { decoder }), ...(slice && { slice }) } };
    this.decodeValue = resolver.decoderOfValue(this.own, { maxDepth, maxItems, maxLength, maxBytesRead, byteFormat, objectId });
  }

  // The rest is only looked up for the values that need it: those with a `slice` or a filter, and all in a debug log.

  get decoderName(): string {
    return (this.name ??= decoderName(this.chosen) ?? (this.hasRuntimeType ? "by runtime type" : "by type"));
  }

  get isSliceable(): boolean {
    return this.resolver.isSliceable(this.declaredType);
  }

  get isTerminatedText(): boolean {
    return this.resolver.endsAtTerminator(this.declaredType, decoderName(this.chosen));
  }

  get countIn(): CountIn | undefined {
    return this.resolver.countIn(this.declaredType);
  }

  get filterConstants(): Constants | undefined {
    const { resolver, declaredType, chosen } = this;
    // The elements of a list are compared one by one.
    const elementType = this.hasRuntimeType ? undefined : resolver.converterOf(declaredType, resolver.decodable.settings).elementType;
    const choice = chosen ?? [declaredType, elementType].flatMap((name) => (name && resolver.typeInHookFile(name)?.decoder) || [])[0];
    return choice === undefined ? undefined : constantsForFilter(choice, resolver);
  }

  // In a debug log, e.g. of a `slice` that needs the decoder of another parameter.
  toJSON(): string {
    return this.decoderName;
  }

  private get hasRuntimeType(): boolean {
    return this.resolver.runtimeType(this.declaredType) !== undefined;
  }

  private get chosen(): DecoderChoice | undefined {
    const { resolver, declaredType, own } = this;
    if (this.hasRuntimeType) return resolver.decodable.settings.decoder;
    return resolver.sourcesOf(declaredType, declaredType, own).find((source) => source.settings.decoder)?.settings.decoder;
  }

  decode(value: T, slice?: DecoderArgValues): DecodedValue {
    const { type, name } = this.resolver.decodable;
    return decodedValueOf(type, name, this.decodeValue(value, slice, this.resolver));
  }
}
