import type { Decodable } from "../../../../shared/decoders/framework/decodable";
import type { Member, ValueSettings } from "../../../../shared/decoders/framework/decoderTypes";
import { Placeholder } from "../../../../shared/decoders/framework/decoderTypes";
import type { CMemory } from "../../../../shared/native/decoders/helpers/cMemory";
import { NativeValueConverter } from "../../../../shared/native/decoders/framework/nativeValueConverter";
// An object of one language can have fields of the other one, so the two converters need each other.
// oxlint-disable-next-line import/no-cycle, no-restricted-imports
import { swiftFieldsOf } from "../../../swift/decoders/framework/swiftDecoderResolver";
import { objcTypeNameFromEncoding } from "../../objcBridgeWorkarounds";
import type { ObjcTypes } from "../../objcTypes";
import { fieldsOfClass } from "../helpers/objcFields";
import type { ObjcMethod } from "../helpers/objcMethods";
import { methodOfClass, propertiesOfClass } from "../helpers/objcMethods";
import { classOfType } from "../helpers/objcObjects";

// Of a type that `typeOfField()` doesn't know. Without the hint, an event would say nothing about what the object has there.
function undecodableField(encoding: string): Omit<Member<NativePointer>, "name"> {
  const type = objcTypeNameFromEncoding(encoding);
  const hint = new Placeholder(encoding === "" ? "[type not found, not decoded]" : `[${type} not decoded]`);
  return { type, isUndecodable: true, read: () => hint };
}

// The values of C, and the objects of Objective-C, whose class says how they are read.
export class ObjcValueConverter extends NativeValueConverter {
  private readonly objcClass = classOfType(this.type);
  private knownFields?: Member<NativePointer>[];

  constructor(
    type: string,
    names: readonly string[],
    memory: CMemory,
    settings: ValueSettings,
    private readonly decodable: Decodable,
  ) {
    super(type, names, memory, settings);
  }

  // Those that its classes declare in Objective-C, then those that they declare in Swift.
  override fields(): Member<NativePointer>[] {
    if (!this.objcClass) return super.fields();
    return (this.knownFields ??= this.fieldsOfObject(this.objcClass));
  }

  override methods(): Member<NativePointer>[] {
    return this.objcClass ? propertiesOfClass(this.objcClass).flatMap((method) => this.memberOf(method) ?? []) : [];
  }

  override methodNamed(name: string): Member<NativePointer> | undefined {
    const method = this.objcClass && methodOfClass(this.objcClass, name);
    return method && this.memberOf(method);
  }

  private get types(): ObjcTypes {
    return this.memory.types as ObjcTypes;
  }

  private fieldsOfObject(objcClass: NativePointer): Member<NativePointer>[] {
    const swiftFields = swiftFieldsOf(objcClass, this.decodable);
    const namesInSwift = new Set(swiftFields.map(({ name, hiddenName }) => hiddenName ?? name));
    const fields = fieldsOfClass(objcClass).flatMap(({ name, hiddenName, encoding, offset }): Member<NativePointer>[] => {
      const type = this.types.typeOfField(encoding);
      if (type === undefined) return namesInSwift.has(hiddenName ?? name) ? [] : [{ name, hiddenName, ...undecodableField(encoding) }];
      const read = this.memory.safeReaderOf(type);
      return [{ name, hiddenName, type, read: (object) => read(object.add(offset)) }];
    });
    const names = new Set(fields.map(({ name }) => name));
    return [...fields, ...swiftFields.filter(({ name }) => !names.has(name))];
  }

  private memberOf({ name, encoding, isAvailable, call }: ObjcMethod): Member<NativePointer> | undefined {
    const type = this.types.typeOfField(encoding);
    return type === undefined ? undefined : { name, type, ...(isAvailable && { isAvailable }), read: call };
  }
}
