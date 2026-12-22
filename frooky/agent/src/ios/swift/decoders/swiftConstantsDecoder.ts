import { decodeBitmask, decodeConstant } from "../../../shared/decoders/constantNames";
import { readIntegerForConstants } from "./swiftNumbers";
import { UnwrappedSwiftDecoder } from "./unwrappedSwiftDecoder";

export class SwiftConstantsDecoder extends UnwrappedSwiftDecoder {
  readonly decoderName = "SwiftConstantsDecoder";
  override readonly description = "Decodes a Swift integer, an imported C enum or the `rawValue` of a struct as the name of its constant.";

  private readonly constants = this.requiredConstants("{ constant: { open: 1 } }");

  protected decodeUnwrapped(value: unknown): unknown {
    const int = readIntegerForConstants(value, this.baseType);
    return int ? decodeConstant(int.value, this.constants) : this.decodeByType(value);
  }
}

export class SwiftBitmaskDecoder extends UnwrappedSwiftDecoder {
  readonly decoderName = "SwiftBitmaskDecoder";
  override readonly description =
    "Decodes a Swift integer, an imported C option set or the `rawValue` of an `OptionSet` as the names of the constants whose bits are set.";

  private readonly constantSet = { constants: this.requiredConstants("{ bitmask: { read: 1 } }") };

  protected decodeUnwrapped(value: unknown): unknown {
    const int = readIntegerForConstants(value, this.baseType);
    return int ? decodeBitmask(int.bits, this.constantSet) : this.decodeByType(value);
  }
}
