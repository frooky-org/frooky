import { MetadataKind } from "frida-swift-bridge/abi";
import { OBJECT_LIMITS, Placeholder } from "../../../shared/decoders/valueReader";
import type { Content, Member, ValueReader } from "../../../shared/decoders/valueReader";
import { isObject } from "../../objc/decoders/objcClassInfo";
import { importedCKindOf } from "../../native/decoders/importedCTypes";
import { objcObjects, typeOfObject } from "../../objc/decoders/objcObjects";
import { matchesSwiftType } from "../swiftTypeNames";
import { isSwiftBridgeObject } from "./swiftBridging";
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

// The value of a field as its type takes it.
export function valueOfField(field: StoredField, owner: unknown): unknown {
  const value = valueOfType(fieldIn(field, owner), field.type);
  if (!field.canDangle || value === null || value === undefined) return value;
  const address = addressOfInstance(value);
  return isObject(address) ? value : new Placeholder(address.toString());
}

// An Objective-C object in a Swift hook is read as in an Objective-C hook.
export class SwiftReader implements ValueReader<SwiftHookValue> {
  constructor(private readonly objcFieldsOf: (type: string) => Member<any>[]) {}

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
    if (objcObjects.isType(type)) return this.objcFieldsOf(type);
    const name = baseTypeOf(type);
    const isShownByFields = [contentOf(name)?.shows].flat().includes("fields");
    if (!isShownByFields) return [];
    return storedFieldsOf(name).map((field) => ({ name: field.name, type: field.type, read: (value) => valueOfField(field, value) }));
  }

  isSliceable(): boolean {
    return false;
  }
}
