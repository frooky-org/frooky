import { asSwiftObject, ClassInstance } from "frida-swift-bridge/abi";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import type { Decodable } from "../../../shared/decoders/decodable";
import { addressHashCode } from "../../../shared/utils";
import { importedCKindOf } from "../../importedCTypes";
import { isTaggedPointer } from "../../objc/decoders/objcClassInfo";
import { objectIdentity } from "../../objc/decoders/objcObjectDecoder";
import { unwrapInterceptorValue } from "../swiftBridgeWorkarounds";
import { isSwiftBridgeObject } from "./swiftBridging";
import type { SwiftHookValue } from "./swiftValueDecoder";
import { isObjcClassName, isSwiftClassName, stripOptionalLayers } from "./swiftValueTypes";

// The class and id of a class instance, also of an Objective-C class. Undefined for a value, which has no identity.
function instanceIdentity(unwrapped: unknown, baseType: string): Pick<DecodedValue, "value" | "hashCode"> | undefined {
  // A hook gets an instance as an object of the bridge or, e.g. as a return value, as its address.
  const instance = unwrapped instanceof NativePointer && isSwiftClassName(baseType) ? asSwiftObject(new ClassInstance(unwrapped)) : unwrapped;
  if (isSwiftBridgeObject(instance)) {
    if (instance.$kind !== "object" || instance.$handle.isNull()) return undefined;
    return { value: instance.$type.name, hashCode: addressHashCode(instance.$handle) };
  }
  if (!(instance instanceof NativePointer) || instance.isNull() || isTaggedPointer(instance)) return undefined;
  return importedCKindOf(baseType) === "object" || isObjcClassName(baseType) ? objectIdentity(instance) : undefined;
}

export class SwiftHashCodeDecoder extends Decoder<SwiftHookValue> {
  readonly decoderName = "SwiftHashCodeDecoder";
  override readonly description =
    "Decodes a class instance as its class, with a hash of its address as `hashCode`, the `hashCode` of the events about it. A struct or enum is decoded as without a decoder.";

  constructor(
    decodable: Decodable,
    private readonly valueDecoder: Decoder<SwiftHookValue>,
  ) {
    super(decodable);
  }

  decode(value: SwiftHookValue): DecodedValue {
    const identity = instanceIdentity(unwrapInterceptorValue(value, this.type), stripOptionalLayers(this.type));
    return identity ? { type: this.type, name: this.name, ...identity } : this.valueDecoder.decode(value);
  }
}
