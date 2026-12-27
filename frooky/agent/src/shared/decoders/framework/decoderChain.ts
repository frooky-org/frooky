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
  // A filter can use the values of these instead of their names.
  readonly filterConstants: Constants | undefined;
  decode(value: T, slice?: DecoderArgValues): DecodedValue;
}

export class DecoderChain<T> implements ResolvedDecoder<T> {
  readonly decoderName: string;
  readonly declaredType: string;
  readonly isSliceable: boolean;
  readonly isTerminatedText: boolean;
  private readonly filteredChoice: DecoderChoice | undefined;
  private readonly decodeValue: Decode<T>;

  constructor(private readonly resolver: BaseDecoderResolver<T>) {
    const { type, origin = "hookFile", settings } = resolver.decodable;
    const { ownLimits, decoder, slice, maxDepth, maxItems, maxLength, maxBytesRead, byteFormat, objectId } = settings;
    const own: OwnSettings = { [origin]: { ...ownLimits, ...(decoder && { decoder }), ...(slice && { slice }) } };
    const hasRuntimeType = resolver.runtimeType(type) !== undefined;
    const chosen = hasRuntimeType ? decoder : resolver.sourcesOf(type, type, own).find((source) => source.settings.decoder)?.settings.decoder;
    const name = decoderName(chosen);

    this.declaredType = type;
    this.decoderName = name ?? (hasRuntimeType ? "by runtime type" : "by type");
    this.isSliceable = resolver.isSliceable(type);
    this.isTerminatedText = resolver.endsAtTerminator(type, name);
    // The elements of a list are compared one by one.
    const elementType = hasRuntimeType ? undefined : resolver.converterOf(type, settings).elementType;
    this.filteredChoice = chosen ?? [type, elementType].flatMap((name) => (name && resolver.typeInHookFile(name)?.decoder) || [])[0];
    this.decodeValue = resolver.decoderOf(type, own, { maxDepth, maxItems, maxLength, maxBytesRead, byteFormat, objectId });
  }

  // Only looked up for a value with a filter, as the constants of a class take a while to read.
  get filterConstants(): Constants | undefined {
    return this.filteredChoice === undefined ? undefined : constantsForFilter(this.filteredChoice, this.resolver);
  }

  decode(value: T, slice?: DecoderArgValues): DecodedValue {
    const { type, name } = this.resolver.decodable;
    return decodedValueOf(type, name, this.decodeValue(value, slice));
  }
}
