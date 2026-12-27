import type Java from "frida-java-bridge";
import { BaseDecoderResolver } from "../../../shared/decoders/baseDecoderResolver";
import type { Constants } from "../../../shared/decoders/constantNames";
import type { Decodable } from "../../../shared/decoders/decodable";
import type { Member, TypeEntry } from "../../../shared/decoders/decoderTypes";
import type { JavaClassConstants } from "../../../shared/frookySettings";
import { isPrimitiveTypeName, toJavaTypeName, withoutPackage } from "../../../shared/input/inputJavaNames";
import { cached, exactInteger } from "../../../shared/utils";
import { borrowAs } from "../javaBridgeWorkarounds";
import { inLocalFrame, isInstanceOf, isSameObject, JAVA_OBJECT, RuntimeClassName } from "../jni";
import { runsAppCode, typeNames } from "./helpers/javaAppCode";
import { javaBits } from "./helpers/javaBits";
import { classConstants } from "./helpers/javaConstants";
import { hasFixedType, isArray, isObject, ruleFor } from "./javaDecodingRules";
import { javaFields, javaMethods } from "./helpers/javaMembers";
import { JAVA_REGISTRY } from "./javaRegistry";
import { BOXED, handleOf, useClassOf, useJavaClass } from "./helpers/javaValues";

function membersOf(type: string, list: (type: string) => Member<any>[]): Member<any>[] {
  if (!isObject(type)) return [];
  return list(type).map((member) => ({ ...member, read: (object) => member.read(handleOf(object)) }));
}

export class JavaDecoderResolver extends BaseDecoderResolver<any> {
  // Tells whether an object is shown by its members, and not because the hook file says so. Undefined for a type without objects.
  showsMembersByDefault(): ((object: any) => boolean) | undefined {
    const typeOf = this.runtimeType(this.decodable.type);
    if (!typeOf) return undefined;
    const showsMembers = cached((type) => ["fields", "call"].includes(this.defaultDecoderOf(type) ?? ""));
    return (object) => showsMembers(typeOf(object));
  }

  protected copyWith(decodable: Decodable): JavaDecoderResolver {
    return new JavaDecoderResolver(decodable);
  }

  isNull(value: any): boolean {
    return value === null || value === undefined || (value instanceof NativePointer && value.isNull());
  }

  override canBeNull(type: string): boolean {
    return !isPrimitiveTypeName(type);
  }

  runtimeType(declared: string | undefined): ((value: any) => string) | undefined {
    if (declared !== undefined && hasFixedType(declared)) return undefined;
    const classes = new Map<string, Java.Wrapper>();
    const type = new RuntimeClassName((name, object) => {
      if (isArray(name)) return name;
      let javaClass = classes.get(name);
      if (!javaClass) classes.set(name, (javaClass = useClassOf(borrowAs(object, useJavaClass(JAVA_OBJECT)), name).class));
      // Class loaders can have different classes of one name, and ART ends the app if frooky reads a field of the wrong one.
      return isInstanceOf(object, javaClass.$h) ? name : JAVA_OBJECT;
    });
    return (value) => type.of(handleOf(value));
  }

  // The reference, as of a value in a list or a map: the bridge wraps an array in an `Object` without its elements.
  override opened(value: any): any {
    return handleOf(value);
  }

  typeNames(type: string): string[] {
    return isObject(type) ? typeNames(type) : [type];
  }

  override nameInHookFile(type: string, names: readonly string[]): string | undefined {
    return [type, withoutPackage(type)].map(toJavaTypeName).find((name) => names.includes(name));
  }

  settingsOf(type: string): TypeEntry<any> | undefined {
    return JAVA_REGISTRY.types[toJavaTypeName(type)];
  }

  ruleFor(type: string): TypeEntry<any> {
    return ruleFor(type);
  }

  fields(type: string): Member<any>[] {
    return membersOf(type, javaFields);
  }

  override methods(type: string): Member<any>[] {
    return membersOf(type, javaMethods);
  }

  override runsAppCode(type: string, declaredBy: string): boolean {
    // The name of an enum is a field.
    return declaredBy !== "java.lang.Enum" && isObject(type) && runsAppCode(type, declaredBy);
  }

  override isItself(type: string, memberType: string): ((object: any, value: any) => boolean) | undefined {
    return typeNames(type).includes(memberType) ? (object, value) => !this.isNull(value) && isSameObject(handleOf(object), value) : undefined;
  }

  override namedConstants(options: unknown, type?: string, asBits = false): Constants | undefined {
    const { declaringClass } = this.decodable;
    const { class: className = declaringClass, names = "*" } = (options ?? {}) as JavaClassConstants;
    if (className === undefined) return undefined;
    const primitive = type && (BOXED[type]?.primitive ?? type);
    const constants = classConstants(className, names, primitive, declaringClass);
    if (!asBits || !primitive) return constants as Constants;
    return Object.fromEntries(Object.entries(constants).map(([name, value]) => [name, exactInteger(javaBits(value, primitive)!.toString())]));
  }

  override isSliceable(type: string): boolean {
    return isArray(type);
  }

  override freeingReferences<R>(read: () => R): R {
    return inLocalFrame(read);
  }
}
