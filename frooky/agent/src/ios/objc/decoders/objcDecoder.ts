import ObjC from "frida-objc-bridge";
import { BaseDecoder } from "../../../shared/decoders/baseDecoder";
import type { DecodeSettings } from "../../../shared/decoders/framework/decoderTypes";
import type { OpenValue } from "../../../shared/decoders/framework/innerValue";

const handleOf = (value: unknown): NativePointer | undefined =>
  value instanceof ObjC.Object ? value.handle : value instanceof NativePointer ? value : undefined;

// A decoder for classes of Objective-C. decode() gets the object as an object of Frida, also in a native or a Swift hook.
export abstract class ObjcDecoder extends BaseDecoder<ObjC.Object> {
  private readonly converters = new Map<string, OpenValue["converter"]>([[this.type, this.converter]]);

  override run(raw: unknown, settings: DecodeSettings): unknown {
    // A Swift hook can have the object in one of its own.
    const object = handleOf(raw) ?? (raw as { $handle: NativePointer }).$handle;
    const wrapper = new ObjC.Object(object);
    return this.returnsEventValue ? this.decode(wrapper, settings) : this.decodeWhole(wrapper, settings);
  }

  // Every object says its class.
  protected override openOther(value: unknown): OpenValue {
    const object = handleOf(value);
    if (!object || object.isNull()) throw new Error(`${String(value)} is no object`);
    const { resolver } = this.context;
    const type = resolver.runtimeType(undefined)!(object);
    let converter = this.converters.get(type);
    if (!converter) this.converters.set(type, (converter = resolver.converterOf(type, {})));
    return { converter, value: object };
  }
}
