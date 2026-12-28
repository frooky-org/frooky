import type { ResolvedDecoder } from "../../../../shared/decoders/framework/decoderChain";
import type { Decodable } from "../../../../shared/decoders/framework/decodable";
import type { ValueSettings } from "../../../../shared/decoders/framework/decoderTypes";
import { NativeDecoderResolver } from "../../../../shared/native/decoders/framework/nativeDecoderResolver";
import ObjC from "frida-objc-bridge";
import type { StructLayout } from "../../objcBridgeWorkarounds";
import { OBJC_HOOK_REGISTRY, ObjcTypes, objcValueKind } from "../../objcTypes";
import { classOfType } from "../helpers/objcObjects";
import { ObjcUnsupportedValue } from "./objcUnsupportedValue";
// oxlint-disable-next-line import/no-cycle
import { ObjcValueConverter } from "./objcValueConverter";

export interface ObjcDecodable extends Decodable {
  // Of a struct that the method takes or returns by value.
  structLayout?: StructLayout;
}

// An Objective-C hook has the values of a native hook, and objects and structs by value.
export class ObjcDecoderResolver extends NativeDecoderResolver {
  declare readonly types: ObjcTypes;
  private readonly converters = new Map<string, ObjcValueConverter>();

  constructor(decodable: ObjcDecodable) {
    const { type, types, structLayout } = decodable;
    super(decodable, OBJC_HOOK_REGISTRY, new ObjcTypes(types, structLayout && { type, layout: structLayout }));
  }

  protected override copyWith(decodable: Decodable): ObjcDecoderResolver {
    return new ObjcDecoderResolver(decodable);
  }

  // Only the method says how a struct is laid out that it takes or returns by value.
  protected override hasOnlyDefaults(): boolean {
    return (this.decodable as ObjcDecodable).structLayout === undefined && super.hasOnlyDefaults();
  }

  override resolveDecoder(): ResolvedDecoder<NativePointer> {
    const { type, structLayout } = this.decodable as ObjcDecodable;
    const isUnsupported = objcValueKind(type).kind === "unsupported" && !structLayout;
    return isUnsupported ? new ObjcUnsupportedValue(this.decodable) : super.resolveDecoder();
  }

  // To find the fields of a class takes a while, so there is one converter for all objects of a class.
  override converterOf(type: string, settings: ValueSettings, declared?: string): ObjcValueConverter {
    const create = () => new ObjcValueConverter(type, this.typeNames(type, declared), this.memory, settings, this.decodable);
    if (!classOfType(type)) return create();
    const key = `${type} ${declared ?? ""}`;
    let converter = this.converters.get(key);
    if (!converter) this.converters.set(key, (converter = create()));
    return converter;
  }

  override objectOfBridge(value: object): { value: NativePointer } | undefined {
    return value instanceof ObjC.Object ? { value: value.handle } : undefined;
  }
}
