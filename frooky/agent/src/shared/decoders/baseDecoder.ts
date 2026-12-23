import type { Decodable } from "./decodable";
import type { DecodedValue } from "./decodedValue";
import type { DecoderArgRole, DecoderArgValues } from "./decoderArgs";
import { constantsWithValues } from "./decoderChoice";
import type { ConstantValues, DecoderSettings } from "../frookySettings";

export abstract class Decoder<TValue> {
  // Explicit name for log messages because class names are minified in release builds.
  public abstract readonly decoderName: string;
  // What `slice` can select, none on a value without parts.
  public readonly sliceRoles: readonly DecoderArgRole[] = [];
  // Text that ends at a terminator without a length, which C APIs also ask for with a negative length.
  public readonly isTerminatedText: boolean = false;
  // A filter can use the values of these instead of their names.
  public readonly filterConstants: ConstantValues | undefined;

  protected decodable: Decodable;
  protected settings: DecoderSettings;
  protected type: string;
  protected name?: string;

  constructor(decodable: Decodable) {
    this.decodable = decodable;
    this.settings = decodable.settings;
    this.type = decodable.type;
    this.name = decodable.name;
    this.filterConstants = constantsWithValues(decodable.settings.decoder);
  }

  public get declaredType(): string {
    return this.type;
  }

  public abstract decode(value: TValue, args?: DecoderArgValues): DecodedValue;
}
