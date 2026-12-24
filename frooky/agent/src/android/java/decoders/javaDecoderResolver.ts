import type Java from "frida-java-bridge";
import { BaseDecoderResolver } from "../../../shared/decoders/baseDecoderResolver";
import type { Decodable } from "../../../shared/decoders/decodable";
import type { Decode, DecoderContext, Member, TypeEntry } from "../../../shared/decoders/decoderTypes";
import type { JavaClassFromBytes } from "../../../shared/frookySettings";
import { toJavaTypeName, withoutPackage } from "../../../shared/inputParsing/inputJavaNames";
import { borrowAs } from "../javaBridgeWorkarounds";
import { inLocalFrame, isInstanceOf, isSameObject, JAVA_OBJECT, RuntimeClassName } from "../jni";
import { runsAppCode, typeNames } from "./javaAppCode";
import { javaBits } from "./javaBits";
import { classConstants } from "./javaConstants";
import { hasFixedType, isArray, isObject, ruleFor } from "./javaDecodingRules";
import { javaFields, javaMethods } from "./javaMembers";
import { JAVA_REGISTRY } from "./javaRegistry";
import { BOXED, handleOf, useClassOf, useJavaClass } from "./javaValues";

function membersOf(type: string, list: (type: string) => Member<any>[]): Member<any>[] {
  if (!isObject(type)) return [];
  return list(type).map((member) => ({ ...member, read: (object) => member.read(handleOf(object)) }));
}

export class JavaDecoderResolver extends BaseDecoderResolver<any> {
  protected copyWith(decodable: Decodable): JavaDecoderResolver {
    return new JavaDecoderResolver(decodable);
  }

  isNull(value: any): boolean {
    return value === null || value === undefined || (value instanceof NativePointer && value.isNull());
  }

  runtimeType(declared: string | undefined): ((value: any) => string) | undefined {
    if (declared !== undefined && hasFixedType(declared)) return undefined;
    const className = new RuntimeClassName();
    const classes = new Map<string, Java.Wrapper>();
    return (value) => {
      const object = handleOf(value);
      const name = className.of(object);
      if (isArray(name)) return name;
      let javaClass = classes.get(name);
      if (!javaClass) classes.set(name, (javaClass = useClassOf(borrowAs(object, useJavaClass(JAVA_OBJECT)), name).class));
      // Class loaders can have different classes of one name, and ART ends the app if frooky reads a field of the wrong one.
      return isInstanceOf(object, javaClass.$h) ? name : JAVA_OBJECT;
    };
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

  override isSame(object: any, value: any): boolean {
    return value instanceof NativePointer && isSameObject(handleOf(object), value);
  }

  override namedConstants({ options, type }: DecoderContext<any>, asBits: boolean): Record<string, number> | undefined {
    const { declaringClass } = this.decodable;
    const { class: className = declaringClass, fields = "*" } = (options ?? {}) as { class?: string; fields?: string };
    if (className === undefined) return undefined;
    const primitive = BOXED[type]?.primitive ?? type;
    const constants = classConstants(className, fields, primitive, declaringClass);
    const valueOf = (value: unknown) => (asBits ? javaBits(value, primitive)!.toNumber() : (value as number));
    return Object.fromEntries(Object.entries(constants).map(([name, value]) => [name, valueOf(value)]));
  }

  override decoderAs(type: string, context: DecoderContext<any>): Decode<any> | undefined {
    return JAVA_REGISTRY.fromBytes[type as JavaClassFromBytes]?.(context);
  }

  override isSliceable(type: string): boolean {
    return isArray(type);
  }

  override freeingReferences<R>(read: () => R): R {
    return inLocalFrame(read);
  }
}
