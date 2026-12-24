import type { ConstantValues } from "../frookySettings";
import { Decoder } from "./baseDecoder";
import type { BaseDecoderResolver } from "./baseDecoderResolver";
import type { DecodedValue } from "./decodedValue";
import { ObjectId } from "./decodedValue";
import type { DecoderArgRole, DecoderArgValues } from "./decoderArgs";
import { DECODER_ARG_ROLES } from "./decoderArgs";
import { constantsWithValues, decoderName } from "./decoderChoice";
import { decoderFactory } from "./decoders";
import type { Decode, OwnSettings } from "./decoderTypes";

// The decoder of a parameter or a return value.
export class ValueDecoder<T> extends Decoder<T> {
  readonly decoderName: string;
  override readonly sliceRoles: readonly DecoderArgRole[];
  override readonly isTerminatedText: boolean;
  override readonly filterConstants: ConstantValues | undefined;
  private readonly show: Decode<T>;

  constructor(resolver: BaseDecoderResolver<T>) {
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
    this.filterConstants = constantsWithValues(
      chosen ?? [type, elementType].map((name) => name && resolver.typeInHookFile(name)?.decoder).find(Boolean),
    );
    this.show = resolver.decoderOf(type, own, { maxDepth, maxItems, maxLength, maxBytesRead, byteFormat });
  }

  decode(value: T, slice?: DecoderArgValues): DecodedValue {
    const { type, name } = this;
    const shown = this.show(value, slice);
    return shown instanceof ObjectId ? { type, name, value: shown.value, hashCode: shown.hashCode } : { type, name, value: shown };
  }
}
