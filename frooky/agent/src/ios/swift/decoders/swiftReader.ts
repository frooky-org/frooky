import ObjC from "frida-objc-bridge";
import { MetadataKind } from "frida-swift-bridge/abi";
import type { ValueLookup } from "../../../shared/decoders/decoderTypes";
import { OBJECT_LIMITS, Placeholder } from "../../../shared/decoders/valueReader";
import type { Content, Member, ValueReader } from "../../../shared/decoders/valueReader";
import { isObject } from "../../objc/decoders/objcClassInfo";
import { importedCKindOf } from "../../native/decoders/importedCTypes";
import { objcObjects, typeOfClass, typeOfObject } from "../../objc/decoders/objcObjects";
import { matchesSwiftType } from "../swiftTypeNames";
import { isSwiftBridgeObject, retainAutorelease, typeBridgesToObjc, withBridgedObject } from "./swiftBridging";
import { contentOf, REFERENCE, valueOfType } from "./swiftContents";
import { AnyValue } from "./swiftMemoryReaders";
import type { SwiftHookValue } from "./swiftValues";
import { addressOfInstance, openedValue, typeOfInstance, typeOfValue } from "./swiftValues";
import type { StoredField } from "./swiftValueTypes";
import { baseTypeOf, classNamesOf, isClassType, isObjcClassName, metadataOfType, storedFieldsOf } from "./swiftValueTypes";

// Of a constant that has a type of its own in Swift, e.g. `__C.NSURLResourceKey` for an NSString.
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
  const bridged = typeBridgesToObjc(name) ? ObjC.classes[name.replace(/^.*\./, "NS")] : undefined;
  return bridged && typeOfClass(bridged.handle);
}

// The value of a field as its type takes it.
export function valueOfField(field: StoredField, owner: unknown): unknown {
  const value = valueOfType(fieldIn(field, owner), field.type);
  if (!field.canDangle || value === null || value === undefined) return value;
  const address = addressOfInstance(value);
  return isObject(address) ? value : new Placeholder(address.toString());
}

// An Objective-C object in a Swift hook is read as in an Objective-C hook.
export class SwiftReader implements ValueReader<SwiftHookValue> {
  // `objc` decodes the values of an Objective-C object.
  constructor(private readonly objc: () => ValueLookup<NativePointer>) {}

  // A struct is data.
  objectLimits(type: string): { fields: number; levels: number } {
    return objcObjects.isType(type) || isClassType(baseTypeOf(type)) ? OBJECT_LIMITS : { fields: Infinity, levels: Infinity };
  }

  isNull(value: unknown): boolean {
    if (value instanceof AnyValue) return this.isNull(value.value);
    if (value instanceof NativePointer) return value.isNull();
    return value === null || value === undefined || (isSwiftBridgeObject(value) && value.$handle.isNull());
  }

  runtimeType(declared: string | undefined): ((value: unknown) => string) | undefined {
    // Of an element of a collection that Objective-C code made.
    if (declared === undefined) return (object) => typeOfObject(object as NativePointer);
    const type = baseTypeOf(declared);
    if (isObjcType(type)) return (object) => typeOfObject(object as NativePointer);
    if (isClassType(type)) return typeOfInstance;
    return contentOf(type) ? undefined : typeOfValue;
  }

  opened(value: unknown): unknown {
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

  shownType(type: string): string | undefined {
    return objcObjects.shownType!(type);
  }

  // Only the class of an Objective-C object says more than the declared type, e.g. NSConstantString.
  classNamedBy(declared: string): string | undefined {
    const type = baseTypeOf(declared);
    return isObjcClassName(type) ? undefined : type;
  }

  // As in `params`: also without the module or the generic arguments, or as `[Int]`. `[Int]` is closer than `Array`.
  nameInHookFile(type: string, names: readonly string[]): string | undefined {
    if (names.includes(type)) return type;
    const matching = names.filter((name) => matchesSwiftType(name, type));
    return matching.find((name) => matching.every((other) => matchesSwiftType(other, name))) ?? matching[0];
  }

  content(type: string): Content<any> {
    return objcObjects.isType(type) ? objcObjects.contentOf(type) : (contentOf(baseTypeOf(type)) ?? REFERENCE);
  }

  fields(type: string): Member<unknown>[] {
    if (objcObjects.isType(type))
      return this.objc()
        .reader.fields(type)
        .map((field) => ({ lookup: this.objc(), ...field }));
    const name = baseTypeOf(type);
    const isShownByFields = [contentOf(name)?.shows].flat().includes("fields");
    if (!isShownByFields) return [];
    return storedFieldsOf(name).map((field) => ({ name: field.name, type: field.type, read: (value) => valueOfField(field, value) }));
  }

  methods(type: string): Member<unknown>[] {
    const objcType = objcTypeOf(type);
    return objcType === undefined ? [] : this.objc().reader.methods!(objcType).map((method) => this.methodOf(type, method));
  }

  methodNamed(type: string, name: string): Member<unknown> | undefined {
    const objcType = objcTypeOf(type);
    const method = objcType === undefined ? undefined : this.objc().reader.methodNamed!(objcType, name);
    return method && this.methodOf(type, method);
  }

  private methodOf(type: string, method: Member<NativePointer>): Member<unknown> {
    const name = baseTypeOf(type);
    if (objcObjects.isType(type) || isClassType(name))
      return { lookup: this.objc(), ...method, read: (value) => method.read(addressOfInstance(value)) };
    const returnsObject = this.objc().reader.runtimeType!(method.type) !== undefined;
    const read = (value: unknown) => {
      const result = withBridgedObject(value, name, (object) => {
        const returned = method.read(object) as NativePointer;
        return returnsObject ? retainAutorelease(returned) : returned;
      });
      if (result === undefined) throw new Error("it can't be converted to an object of Objective-C");
      return result;
    };
    return { lookup: this.objc(), ...method, read };
  }

  isSliceable(): boolean {
    return false;
  }
}
