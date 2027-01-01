import type Java from "frida-java-bridge";
import { BaseDecoderResolver } from "../../../../shared/decoders/framework/baseDecoderResolver";
import type { Constants } from "../../../../shared/decoders/framework/constantNames";
import { unambiguousConstants } from "../../../../shared/decoders/framework/constantNames";
import { settingsIn } from "../../../../shared/decoders/framework/decoderChoice";
import type { Decodable } from "../../../../shared/decoders/framework/decodable";
import { logTypeName } from "../../../../shared/logTypeName";
import type { JavaClassConstants } from "../../../../shared/frookySettings";
import type { SettingsOrigin, TypeRule, ValueSettings } from "../../../../shared/decoders/framework/decoderTypes";
import { isPrimitiveTypeName, toJavaTypeName, withoutPackage } from "../../../../shared/input/inputJavaNames";
import { cached } from "../../../../shared/cache";
import { exactInteger } from "../../../../shared/utils";
import { arrayReference, borrowAs } from "../../javaBridgeWorkarounds";
import { inLocalFrame, isInstanceOf, isSameObject, JAVA_OBJECT, RuntimeClassName } from "../../jni";
import { runsAppCode, typeNames } from "../helpers/javaAppCode";
import { javaBits } from "../helpers/javaBits";
import { classConstants, classOfConstants } from "../helpers/javaConstants";
import { hasFixedType, isArray, isObject, ruleFor } from "./javaDecodingRules";
import { JAVA_DECODERS } from "./decoders.generated";
import { knownType } from "./javaRegistry";
import { JavaValueConverter } from "./javaValueConverter";
import { BOXED, handleOf, useClassOf, useJavaClass } from "../helpers/javaValues";

export interface JavaDecodable extends Decodable {
  // The class with the hooked method. Another class loader can have one of the same name.
  declaringClass?: Java.Wrapper;
}

export class JavaDecoderResolver extends BaseDecoderResolver<any> {
  protected override readonly decoders = JAVA_DECODERS;

  constructor(override readonly decodable: JavaDecodable) {
    super(decodable);
  }

  // Tells whether an object is decoded by its members, and not because the hook file says so. Undefined for a type without objects.
  decodesMembersByDefault(): ((object: any) => boolean) | undefined {
    const typeOf = this.runtimeType(this.decodable.type);
    if (!typeOf) return undefined;
    const decodesMembers = cached((type) => ["fields", "call"].includes(this.defaultDecoderOf(type) ?? ""));
    return (object) => decodesMembers(typeOf(object));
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

  settingsOf(type: string): ValueSettings | undefined {
    return settingsIn(knownType(toJavaTypeName(type)));
  }

  protected ruleFor(type: string): TypeRule<any> {
    return ruleFor(type);
  }

  converterOf(type: string): JavaValueConverter {
    return new JavaValueConverter(type);
  }

  override objectOfBridge(value: object): { value: any } | undefined {
    // The bridge gives an array of objects as a JavaScript array.
    const array = arrayReference(value);
    if (array) return { value: array };
    return (value as Java.Wrapper).$h instanceof NativePointer ? { value } : undefined;
  }

  override runsAppCode(type: string, declaredBy: string): boolean {
    // The name of an enum is a field.
    return declaredBy !== "java.lang.Enum" && isObject(type) && runsAppCode(type, declaredBy);
  }

  override isItself(type: string, memberType: string): ((object: any, value: any) => boolean) | undefined {
    return typeNames(type).includes(memberType) ? (object, value) => !this.isNull(value) && isSameObject(handleOf(object), value) : undefined;
  }

  override namedConstants(options: unknown, type?: string, asBits = false, origin?: SettingsOrigin): Constants | undefined {
    const { declaringClass } = this.decodable;
    const { class: className, names } = (options ?? {}) as JavaClassConstants;
    const javaClass = className === undefined ? declaringClass : classOfConstants(className, declaringClass);
    if (javaClass === undefined) return undefined;
    const primitive = type && (BOXED[type]?.primitive ?? type);
    const all = classConstants(javaClass, names ?? "*", primitive);
    // A filter compares numbers, so it can use every name. The registry shows the flags of an Intent as those of an activity.
    const { constants, sameValue } = origin === "hookFile" ? unambiguousConstants(all) : { constants: all };
    if (sameValue) {
      this.warnOnce(
        `Decoder '${asBits ? "bitmask" : "constant"}' can't name some values of ${this.describe(type!)}: ${sameValue.join(" and ")} of ` +
          `'${logTypeName(javaClass.$className)}' have the same value. Choose ${names === undefined ? "the" : "fewer"} constants with 'names'`,
      );
    }
    if ((!asBits && primitive !== "char") || !primitive) return constants as Constants;
    return Object.fromEntries(Object.entries(constants).map(([name, value]) => [name, exactInteger(javaBits(value, primitive)!.toString())]));
  }

  override isSliceable(type: string): boolean {
    return isArray(type);
  }

  override freeingReferences<R>(read: () => R): R {
    return inLocalFrame(read);
  }
}
