import ObjC from "frida-objc-bridge";
import { MetadataKind } from "frida-swift-bridge/abi";
import { BaseDecoderResolver, OBJECT_LIMITS } from "../../../../shared/decoders/framework/baseDecoderResolver";
import { decoderParts } from "../../../../shared/decoders/framework/decoderChoice";
import type { Decodable } from "../../../../shared/decoders/framework/decodable";
import type { DecodedValue } from "../../../../shared/decoders/framework/decodedValue";
import type { DecoderArgValues } from "../../../../shared/decoders/framework/decoderArgs";
import type { Member, TypeRule, ValueSettings } from "../../../../shared/decoders/framework/decoderTypes";
import { Placeholder } from "../../../../shared/decoders/framework/decoderTypes";
import type { ResolvedDecoder } from "../../../../shared/decoders/framework/decoderChain";
import { DecoderChain } from "../../../../shared/decoders/framework/decoderChain";
import { logger } from "../../../../shared/logger";
import { errorMessage } from "../../../../shared/utils";
import { isObject } from "../../../objc/decoders/helpers/objcClassInfo";
import { importedCKindOf } from "../../../native/decoders/helpers/importedCTypes";
// Objective-C objects can have fields of Swift, see objcDecoderResolver.ts.
// oxlint-disable-next-line import/no-cycle
import { ObjcDecoderResolver } from "../../../objc/decoders/framework/objcDecoderResolver";
import { hasAppCode } from "../../../objc/decoders/helpers/objcAppCode";
import { classOfType, objcObjects, typeOfClass, typeOfObject } from "../../../objc/decoders/helpers/objcObjects";
import { matchesSwiftType } from "../../swiftTypeNames";
import { isSwiftBridgeObject, withBridgedObject } from "../../swiftBridgeWorkarounds";
import { bridgesToObjc, retainAutorelease } from "../helpers/swiftBridging";
import { hasFields, isMemoryPointer, ruleFor, slicedPointerDecoder, valueOfType } from "./swiftDecodingRules";
import { AnyValue } from "../helpers/swiftMemoryReaders";
import { SWIFT_DECODERS } from "./decoders.generated";
import { readersOf, settingsOf } from "./swiftRegistry";
import { SwiftValueConverter } from "./swiftValueConverter";
import type { SwiftHookValue } from "../helpers/swiftValues";
import { addressOfInstance, isGuessedType, NO_OBJECT, openedValue, REFERENCE, typeOfInstance, typeOfValue } from "../helpers/swiftValues";
import type { StoredField } from "../helpers/swiftValueTypes";
import {
  baseTypeOf,
  classNamesOf,
  isClassType,
  isObjcClassName,
  metadataOfType,
  qualifySwiftType,
  storedFieldsOf,
  storedFieldsOfClass,
} from "../helpers/swiftValueTypes";

// Of a constant that has a type of its own in Swift, e.g. `__C.NSURLResourceKey` for an NSString, or an object of Core Foundation.
const isObjcConstant = (type: string): boolean => importedCKindOf(type) === "object";

const isObjcType = (type: string): boolean => isObjcConstant(type) || isObjcClassName(type);

function fieldIn({ name, readAt }: StoredField, value: unknown): unknown {
  if (value instanceof NativePointer || isSwiftBridgeObject(value)) return readAt(addressOfInstance(value));
  // A Date is read as the number that is its only field.
  return typeof value === "object" ? (value as Record<string, unknown>)[name] : value;
}

// The type of the object that a value is in Objective-C, whose methods can be called: those that only Swift knows need new machine
// code, which iOS forbids without a jailbreak.
function objcTypeOf(type: string): string | undefined {
  if (objcObjects.isType(type)) return type;
  const name = baseTypeOf(type);
  const metadata = metadataOfType(name);
  if (metadata?.kind === MetadataKind.Class) return typeOfClass(metadata.handle);
  // E.g. NSURL for Foundation.URL.
  const bridged = metadata && bridgesToObjc(metadata) ? ObjC.classes[name.replace(/^.*\./, "NS")] : undefined;
  return bridged && typeOfClass(bridged.handle);
}

const UNDECODABLE = new Placeholder("[type not found, not decoded]");

// The value of a field as its type takes it.
function valueOfField(field: StoredField, owner: unknown): unknown {
  if (field.isUndecodable) return UNDECODABLE;
  const value = valueOfType(fieldIn(field, owner), field.type);
  if (!field.canDangle || value === null || value === undefined) return value;
  const address = addressOfInstance(value);
  return isObject(address) ? value : new Placeholder(address.toString());
}

class SwiftDecoderChain extends DecoderChain<SwiftHookValue> {
  override decode(value: SwiftHookValue, slice?: DecoderArgValues): DecodedValue {
    return super.decode(valueOfType(value, this.declaredType), slice);
  }
}

// An Objective-C object in a Swift hook is read as in an Objective-C hook.
export class SwiftDecoderResolver extends BaseDecoderResolver<SwiftHookValue> {
  protected override readonly decoders = SWIFT_DECODERS;
  private objcResolver?: ObjcDecoderResolver;

  protected copyWith(decodable: Decodable): SwiftDecoderResolver {
    return new SwiftDecoderResolver(decodable);
  }

  override resolveDecoder(): ResolvedDecoder<SwiftHookValue> {
    return new SwiftDecoderChain(this.copyWith({ ...this.decodable, type: qualifySwiftType(this.decodable.type) }));
  }

  private get objc(): ObjcDecoderResolver {
    return (this.objcResolver ??= new ObjcDecoderResolver(this.decodable));
  }

  // A struct is data.
  override objectLimits(type: string): { fields: number; levels: number } {
    return objcObjects.isType(type) || isClassType(baseTypeOf(type)) ? OBJECT_LIMITS : { fields: Infinity, levels: Infinity };
  }

  isNull(value: unknown): boolean {
    if (typeof value !== "object") return value === undefined;
    if (value === null) return true;
    if (value instanceof AnyValue) return this.isNull(value.value);
    return value instanceof NativePointer ? value.isNull() : isSwiftBridgeObject(value) && value.$handle.isNull();
  }

  runtimeType(declared: string | undefined): ((value: unknown) => string) | undefined {
    // Of an element of a collection that Objective-C code made.
    if (declared === undefined) return (object) => typeOfObject(object as NativePointer);
    const type = baseTypeOf(declared);
    if (isObjcType(type)) return (object) => typeOfObject(object as NativePointer);
    if (isClassType(type)) return typeOfInstance;
    return ruleFor(type) ? undefined : typeOfValue;
  }

  override opened(value: unknown): unknown {
    return openedValue(value);
  }

  typeNames(type: string, declared?: string): string[] {
    const objcClasses = objcObjects.typeNames!(type);
    const constant = declared === undefined ? undefined : baseTypeOf(declared);
    if (objcClasses) return constant !== undefined && isObjcConstant(constant) ? [constant, ...objcClasses] : objcClasses;
    const name = baseTypeOf(type);
    const metadata = metadataOfType(name);
    return metadata?.kind === MetadataKind.Class ? classNamesOf(metadata) : [name];
  }

  override shownType(type: string): string {
    return objcObjects.shownType!(type) ?? type;
  }

  override isNamedBy(declared: string, type: string): boolean {
    const name = baseTypeOf(declared);
    if (name === type || isGuessedType(type) || isObjcConstant(name)) return true;
    if (type === NO_OBJECT) return isObjectType(name);
    if (isObjcClassName(name)) return objcObjects.isNamedBy!(`${name.slice("__C.".length)} *`, type);
    // The symbol of a method and the runtime can write the name of one class in two ways.
    const [declaredClass, runtimeClass] = isClassType(name) ? [name, type].map((typeName) => metadataOfType(typeName)) : [];
    return declaredClass !== undefined && runtimeClass !== undefined && declaredClass.handle.equals(runtimeClass.handle);
  }

  // As in `params`: also without the module or the generic arguments, or as `[Int]`. `[Int]` is closer than `Array`.
  override nameInHookFile(type: string, names: readonly string[]): string | undefined {
    if (names.includes(type)) return type;
    const matching = names.filter((name) => matchesSwiftType(name, type));
    return matching.find((name) => matching.every((other) => matchesSwiftType(other, name))) ?? matching[0];
  }

  settingsOf(type: string): ValueSettings | undefined {
    return settingsOf(type) ?? objcObjects.settingsOf!(type);
  }

  protected ruleFor(type: string, { slice }: ValueSettings = {}): TypeRule<any> {
    if (objcObjects.isType(type)) return objcObjects.ruleFor(type);
    const name = baseTypeOf(type);
    const rule = ruleFor(name) ?? REFERENCE;
    if (!isMemoryPointer(name)) return rule;
    if (!slice) return { ...REFERENCE, needsLength: true };
    if (slice.length === undefined) throw new Error(`the 'slice' of a pointer of Swift needs a 'length'`);
    return { ...rule, decoder: slicedPointerDecoder(name) };
  }

  converterOf(type: string, settings: ValueSettings, declared?: string): SwiftValueConverter {
    const readers = this.typeNames(type, declared).map((name) => readersOf(name) ?? objcObjects.readersOf!(name));
    return new SwiftValueConverter(type, Object.assign({}, this.ruleFor(type, settings), ...readers.reverse()), {
      fields: () => this.fieldsOf(type),
      methods: () => this.methodsOf(type),
      methodNamed: (name) => this.methodNamed(type, name),
    });
  }

  override objectOfBridge(value: object): { value: unknown; type?: string } | undefined {
    if (isSwiftBridgeObject(value)) return { value, type: "Any" };
    return value instanceof ObjC.Object ? { value: value.handle } : undefined;
  }

  override isSliceable(type: string): boolean {
    return isMemoryPointer(baseTypeOf(type));
  }

  private fieldsOf(type: string): Member<unknown>[] {
    if (objcObjects.isType(type))
      return this.objc
        .converterOf(type, {})
        .fields()
        .map((field) => ({ resolver: this.objc, ...field }));
    const name = baseTypeOf(type);
    if (!hasFields(name)) return [];
    return storedFieldsOf(name).map((field) => ({
      name: field.name,
      hiddenName: field.hiddenName,
      type: field.type,
      read: (value) => valueOfField(field, value),
    }));
  }

  private methodsOf(type: string): Member<unknown>[] {
    const objcType = objcTypeOf(type);
    return objcType === undefined
      ? []
      : this.objc
          .converterOf(objcType, {})
          .methods()
          .map((method) => this.methodOf(type, method));
  }

  private methodNamed(type: string, name: string): Member<unknown> | undefined {
    const objcType = objcTypeOf(type);
    const method = objcType === undefined ? undefined : this.objc.converterOf(objcType, {}).methodNamed(name);
    return method && this.methodOf(type, method);
  }

  override runsAppCode(type: string, declaredBy: string): boolean {
    const objcType = objcTypeOf(type);
    if (objcType === undefined) return false;
    const { decoder } = settingsOf(declaredBy) ?? {};
    const calls = decoder && decoderParts(decoder).decoderClass?.calls;
    return calls ? hasAppCode(classOfType(objcType)!, calls) : this.objc.runsAppCode(objcType, declaredBy);
  }

  private methodOf(type: string, method: Member<NativePointer>): Member<unknown> {
    const name = baseTypeOf(type);
    if (objcObjects.isType(type) || isClassType(name))
      return { resolver: this.objc, ...method, read: (value) => method.read(addressOfInstance(value)) };
    const returnsObject = this.objc.runtimeType(method.type) !== undefined;
    const read = (value: unknown) => {
      const result = withBridgedObject(value, name, (object) => {
        const returned = method.read(object) as NativePointer;
        return returnsObject ? retainAutorelease(returned) : returned;
      });
      if (result === undefined) throw new Error("it can't be converted to an object of Objective-C");
      return result;
    };
    return { resolver: this.objc, ...method, read };
  }
}

const isObjectType = (type: string): boolean => isClassType(baseTypeOf(type)) || isObjcClassName(baseTypeOf(type));

// The fields that a class of an Objective-C object declares in Swift, for an Objective-C hook. An object in one of them is
// decoded as in any other place of the hook, and the rest as in a Swift hook.
export function swiftFieldsOf(objcClass: NativePointer, decodable: Decodable): Member<NativePointer>[] {
  try {
    const resolver = new SwiftDecoderResolver(decodable);
    return storedFieldsOfClass(objcClass).map((field) => {
      const { name, hiddenName, type } = field;
      const read = (object: NativePointer) => valueOfField(field, object) as NativePointer | Placeholder | null;
      if (!isObjectType(type)) return { name, hiddenName, type, resolver, read };
      return {
        name,
        hiddenName,
        type: "id",
        read: (object) => {
          const value = read(object);
          return value === null || value instanceof Placeholder ? (value ?? NULL) : addressOfInstance(value);
        },
      };
    });
  } catch (e) {
    // E.g. in an app that is built without the names of its fields.
    logger.debug(`The Swift fields of ${objcClass} can't be read: ${errorMessage(e)}`);
    return [];
  }
}
