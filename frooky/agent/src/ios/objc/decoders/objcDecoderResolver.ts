import type { Decoder } from "../../../shared/decoders/baseDecoder";
import type { Decodable } from "../../../shared/decoders/decodable";
import { decoderParts } from "../../../shared/decoders/decoderChoice";
import type { DecoderFactory, Member } from "../../../shared/decoders/decoderTypes";
import { NativeDecoderResolver } from "../../../shared/native/decoders/nativeDecoderResolver";
import { cached } from "../../../shared/utils";
// An object of one language can have fields of the other one, so the two resolvers need each other.
// oxlint-disable-next-line import/no-cycle, no-restricted-imports
import { swiftFieldsOf } from "../../swift/decoders/swiftDecoderResolver";
import type { StructLayout } from "../objcBridgeWorkarounds";
import { OBJC_HOOK_REGISTRY, ObjcTypes, objcValueKind } from "../objcTypes";
import { hasAppCode } from "./helpers/objcAppCode";
import { fieldsOfClass } from "./helpers/objcFields";
import type { ObjcMethod } from "./helpers/objcMethods";
import { methodOfClass, propertiesOfClass } from "./helpers/objcMethods";
import { classOfType } from "./helpers/objcObjects";
import { ObjcUnsupportedDecoder } from "./objcUnsupportedDecoder";

export interface ObjcDecodable extends Decodable {
  // Of a struct that the method takes or returns by value.
  structLayout?: StructLayout;
}

// An Objective-C hook has the values of a native hook, and objects and structs by value.
export class ObjcDecoderResolver extends NativeDecoderResolver {
  declare readonly types: ObjcTypes;

  constructor(decodable: ObjcDecodable) {
    const { type, types, structLayout } = decodable;
    super(decodable, OBJC_HOOK_REGISTRY, new ObjcTypes(types, structLayout && { type, layout: structLayout }));
  }

  protected override copyWith(decodable: Decodable): ObjcDecoderResolver {
    return new ObjcDecoderResolver(decodable);
  }

  override resolveDecoder(): Decoder<NativePointer> {
    const { type, structLayout } = this.decodable as ObjcDecodable;
    const isUnsupported = objcValueKind(type).kind === "unsupported" && !structLayout;
    return isUnsupported ? new ObjcUnsupportedDecoder(this.decodable) : super.resolveDecoder();
  }

  // Those that its classes declare in Objective-C, then those that they declare in Swift.
  private readonly fieldsOfObject = cached((type): Member<NativePointer>[] => {
    const objcClass = classOfType(type)!;
    const fields = fieldsOfClass(objcClass).flatMap(({ name, encoding, offset }): Member<NativePointer>[] => {
      const fieldType = this.types.typeOfField(encoding);
      if (fieldType === undefined) return [];
      const read = this.safeMemoryReader(fieldType);
      return [{ name, type: fieldType, read: (object) => read(object.add(offset)) }];
    });
    const names = new Set(fields.map(({ name }) => name));
    return [...fields, ...swiftFieldsOf(objcClass, this.decodable).filter(({ name }) => !names.has(name))];
  });

  override fields(type: string): Member<NativePointer>[] {
    return classOfType(type) ? this.fieldsOfObject(type) : super.fields(type);
  }

  override methods(type: string): Member<NativePointer>[] {
    const objcClass = classOfType(type);
    return objcClass ? propertiesOfClass(objcClass).flatMap((method) => this.memberOf(method) ?? []) : [];
  }

  override methodNamed(type: string, name: string): Member<NativePointer> | undefined {
    const objcClass = classOfType(type);
    const method = objcClass && methodOfClass(objcClass, name);
    return method && this.memberOf(method);
  }

  // Only of a decoder that names what it calls, e.g. for a UITextField.
  override runsAppCode(type: string, declaredBy: string): boolean {
    const objcClass = classOfType(type);
    const { decoder } = this.settingsOf(declaredBy) ?? {};
    const { calls } = ((decoder && decoderParts(decoder).options) ?? {}) as Pick<DecoderFactory, "calls">;
    return objcClass !== undefined && calls !== undefined && hasAppCode(objcClass, calls);
  }

  private memberOf({ name, encoding, isAvailable, call }: ObjcMethod): Member<NativePointer> | undefined {
    const type = this.types.typeOfField(encoding);
    return type === undefined ? undefined : { name, type, ...(isAvailable && { isAvailable }), read: call };
  }
}
