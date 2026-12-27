import type Java from "frida-java-bridge";
import { BaseDecoder } from "../../../shared/decoders/baseDecoder";
import type { DecodeSettings } from "../../../shared/decoders/framework/decoderTypes";
import type { OpenValue } from "../../../shared/decoders/framework/innerValue";
import { arrayReference } from "../javaBridgeWorkarounds";
import { inLocalFrame, JAVA_STRING } from "../jni";
import { wrapped } from "./helpers/javaValues";

// A decoder for classes of Java. decode() gets the object as a wrapper of Frida, which is only valid while it runs.
export abstract class JavaDecoder extends BaseDecoder<Java.Wrapper> {
  private readonly converters = new Map<string, OpenValue["converter"]>([[this.type, this.converter]]);
  private readonly typeOf = this.context.resolver.runtimeType(undefined)!;

  override run(raw: unknown, settings: DecodeSettings): unknown {
    const object = (raw instanceof NativePointer ? wrapped(raw, this.type) : raw) as Java.Wrapper;
    return inLocalFrame(() => (this.returnsEventValue ? this.decode(object, settings) : this.decodeWhole(object, settings)));
  }

  // Every object says its class.
  protected override openOther(value: unknown): OpenValue {
    const object = arrayReference(value) ?? value;
    if (this.context.resolver.isNull(object)) throw new Error("it is null");
    const type = typeof object === "string" ? JAVA_STRING : this.typeOf(object);
    let converter = this.converters.get(type);
    if (!converter) this.converters.set(type, (converter = this.context.resolver.converterOf(type, {})));
    return { converter, value: object };
  }
}
