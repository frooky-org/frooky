import { BaseDecoder } from "../../decoders/baseDecoder";
import type { DecodeSettings } from "../../decoders/framework/decoderTypes";
import { InnerValue } from "../../decoders/framework/innerValue";
import type { BaseValueConverter, Cut } from "../../decoders/framework/valueConverter";

// A decoder for types of C. decode() gets a pointer, also for a number, which is then the content of its register: read it with
// toNumber(). A pointer in a struct says nothing about its type, so toText() takes it as a `char *` and toBytes() as a buffer.
export abstract class NativeDecoder extends BaseDecoder<NativePointer> {
  private readonly converters = new Map<string, BaseValueConverter<any>>();
  private structConverter?: BaseValueConverter<any>;

  protected override toText(value: unknown, settings: DecodeSettings): Cut<string> {
    return value instanceof InnerValue ? super.toText(value, settings) : this.readAs("char *", value, settings).toText(value, settings)!;
  }

  protected override toBytes(value: unknown, settings: DecodeSettings): Cut<Uint8Array> {
    if (value instanceof InnerValue) return super.toBytes(value, settings);
    if (settings.slice?.length === undefined) throw new Error("a buffer needs its length: { ...settings, slice: { length } }");
    return this.readAs("void *", value, settings).toBytes(value, settings);
  }

  // The type is the pointer to the struct.
  protected override toFields(value: unknown, ...names: string[]): Record<string, any> {
    const { elementType } = this.converter;
    if (value instanceof InnerValue || elementType === undefined) return super.toFields(value, ...names);
    this.structConverter ??= this.context.resolver.converterOf(elementType, {});
    return this.readMembers("field", { converter: this.structConverter, value }, names);
  }

  private readAs(type: string, value: unknown, { slice }: DecodeSettings): BaseValueConverter<any> {
    if (!(value instanceof NativePointer) || value.isNull()) throw new Error(`${String(value)} is no address`);
    const key = `${type} ${slice?.length !== undefined}`;
    let converter = this.converters.get(key);
    if (!converter) this.converters.set(key, (converter = this.context.resolver.converterOf(type, { slice })));
    return converter;
  }
}
