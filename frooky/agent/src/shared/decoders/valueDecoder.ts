import type { DecoderChoice } from "../frookySettings";
import { Decoder } from "./baseDecoder";
import type { BaseDecoderResolver } from "./baseDecoderResolver";
import type { Constants } from "./constantNames";
import type { DecodedValue } from "./decodedValue";
import { ObjectId } from "./decodedValue";
import type { DecoderArgRole, DecoderArgValues } from "./decoderArgs";
import { DECODER_ARG_ROLES } from "./decoderArgs";
import { decoderName } from "./decoderChoice";
import { constantsForFilter, decoderFactory } from "./decoders";
import type { Decode, OwnSettings } from "./decoderTypes";

// The decoder of a parameter or a return value.
export class ValueDecoder<T> extends Decoder<T> {
  readonly decoderName: string;
  override readonly sliceRoles: readonly DecoderArgRole[];
  override readonly isTerminatedText: boolean;
  private readonly filteredChoice: DecoderChoice | undefined;
  private readonly show: Decode<T>;

  constructor(private readonly resolver: BaseDecoderResolver<T>) {
    const { decodable } = resolver;
    super(decodable);
    const { type, author = "hookFile", settings } = decodable;
    const { ownLimits, decoder, slice, maxDepth, maxItems, maxLength, maxBytesRead, byteFormat } = settings;
    const own: OwnSettings = { [author]: { ...ownLimits, ...(decoder && { decoder }), ...(slice && { slice }) } };
    const hasRuntimeType = resolver.runtimeType(type) !== undefined;
    const chosen = hasRuntimeType ? decoder : resolver.sourcesOf(type, type, own).find((source) => source.settings.decoder)?.settings.decoder;
    const name = decoderName(chosen);

    this.decoderName = name ?? (hasRuntimeType ? "by runtime type" : "by type");
    const ownRoles = chosen === undefined ? undefined : decoderFactory(chosen, resolver.decoders)?.sliceRoles;
    this.sliceRoles = ownRoles ?? (resolver.isSliceable(type) ? DECODER_ARG_ROLES : []);
    this.isTerminatedText = resolver.endsAtTerminator(type, name);
    // The elements of a list are compared one by one.
    const elementType = hasRuntimeType ? undefined : resolver.ruleFor(type, settings).elementType;
    this.filteredChoice = chosen ?? [type, elementType].flatMap((name) => (name && resolver.typeInHookFile(name)?.decoder) || [])[0];
    this.show = resolver.decoderOf(type, own, { maxDepth, maxItems, maxLength, maxBytesRead, byteFormat });
  }

  // Only looked up for a value with a filter, as the constants of a class take a while to read.
  override get filterConstants(): Constants | undefined {
    return this.filteredChoice === undefined ? undefined : constantsForFilter(this.filteredChoice, this.resolver);
  }

  decode(value: T, slice?: DecoderArgValues): DecodedValue {
    const { type, name } = this;
    const shown = this.show(value, slice);
    return shown instanceof ObjectId ? { type, name, value: shown.value, objectId: shown.objectId } : { type, name, value: shown };
  }
}
