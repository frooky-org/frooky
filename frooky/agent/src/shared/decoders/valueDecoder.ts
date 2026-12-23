import type { ConstantValues } from "../frookySettings";
import { Decoder } from "./baseDecoder";
import type { Decodable } from "./decodable";
import type { DecodedValue } from "./decodedValue";
import { ObjectId } from "./decodedValue";
import type { DecoderArgRole, DecoderArgValues } from "./decoderArgs";
import { DECODER_ARG_ROLES } from "./decoderArgs";
import { constantsWithValues, decoderName } from "./decoderChoice";
import { DecoderLookup } from "./decoderLookup";
import { decoderFactory } from "./decoders";
import type { Decode, OwnSettings, Registry } from "./decoderTypes";
import type { ValueReader } from "./valueReader";

// The decoder of a parameter or a return value.
export class ValueDecoder<T> extends Decoder<T> {
  readonly decoderName: string;
  override readonly sliceRoles: readonly DecoderArgRole[];
  override readonly isTerminatedText: boolean;
  override readonly filterConstants: ConstantValues | undefined;
  private readonly show: Decode<T>;

  constructor(decodable: Decodable, reader: ValueReader<T>, registry: Registry) {
    super(decodable);
    const { type, author = "hookFile", settings } = decodable;
    const { ownLimits, decoder, slice, maxDepth, maxItems, maxLength, byteFormat } = settings;
    const own: OwnSettings = { [author]: { ...ownLimits, ...(decoder && { decoder }), ...(slice && { slice }) } };
    const lookup = new DecoderLookup(decodable, reader, registry);
    const hasRuntimeType = reader.runtimeType?.(type) !== undefined;
    const chosen = hasRuntimeType ? decoder : lookup.sourcesOf(type, type, own).find((source) => source.settings.decoder)?.settings.decoder;
    const name = decoderName(chosen);

    this.decoderName = name ?? (hasRuntimeType ? "by runtime type" : "by type");
    const ownRoles = chosen === undefined ? undefined : decoderFactory(chosen, registry)?.sliceRoles;
    this.sliceRoles = ownRoles ?? (reader.isSliceable(type) ? DECODER_ARG_ROLES : []);
    this.isTerminatedText = reader.endsAtTerminator?.(type, name) ?? false;
    // The elements of a list are compared one by one.
    const elementType = hasRuntimeType ? undefined : reader.content(type, settings).elementType;
    this.filterConstants = constantsWithValues(
      chosen ?? [type, elementType].map((name) => name && lookup.typeInHookFile(name)?.decoder).find(Boolean),
    );
    this.show = lookup.decoderOf(type, own, { maxDepth, maxItems, maxLength, byteFormat });
  }

  decode(value: T, slice?: DecoderArgValues): DecodedValue {
    const { type, name } = this;
    const shown = this.show(value, slice);
    return shown instanceof ObjectId ? { type, name, value: shown.value, hashCode: shown.hashCode } : { type, name, value: shown };
  }
}
