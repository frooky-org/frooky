import Java from "frida-java-bridge";
import { logger } from "../../shared/logger";
import { logTypeName } from "../../shared/logTypeName";
import { classObjectOf, declaredMembersOf, methodAccessFlags, superclassesOf, useUninitialized, withClassHandle } from "./javaBridgeWorkarounds";
import { classFactoryOf } from "./javaClassFactories";
import { JAVA_OBJECT, JavaMethod, newGlobalRef } from "./jni";

const ACC_PUBLIC = 0x0001;
const ACC_PRIVATE = 0x0002;
const ACC_FINAL = 0x0010;
const ACC_BRIDGE = 0x0040;
const ACC_INTERFACE = 0x0200;
const ACC_ABSTRACT = 0x0400;
const ACC_SYNTHETIC = 0x1000;

const getModifiers = new JavaMethod<number>("java.lang.Class", "getModifiers", "()I", "int32");
const knownModifiers = new WeakMap<Java.Wrapper, number>();

function modifiersOf(type: Java.Wrapper): number {
  let modifiers = knownModifiers.get(type);
  if (modifiers === undefined) knownModifiers.set(type, (modifiers = withClassHandle(type, (handle) => getModifiers.call(handle))));
  return modifiers;
}

export const isInterface = (type: Java.Wrapper): boolean => (modifiersOf(type) & ACC_INTERFACE) !== 0;
// Also an interface.
export const isAbstractType = (type: Java.Wrapper): boolean => (modifiersOf(type) & ACC_ABSTRACT) !== 0;
export const isFinalClass = (type: Java.Wrapper): boolean => (modifiersOf(type) & ACC_FINAL) !== 0;
// Of Android itself, and not of the app.
export const isBootClass = (type: Java.Wrapper): boolean => String(classObjectOf(type).getClassLoader()?.$className) === "java.lang.BootClassLoader";
export const isObjectClass = (type: Java.Wrapper): boolean => String(type.$className) === JAVA_OBJECT;

export const isStaticMethod = (method: Java.Method): boolean => method.type === Java.MethodType.Static;
export const isBridgeMethod = (method: Java.Method): boolean => (methodAccessFlags(method) & ACC_BRIDGE) !== 0;
export const isAbstractMethod = (method: Java.Method): boolean => (methodAccessFlags(method) & ACC_ABSTRACT) !== 0;
export const isPublicMethod = (method: Java.Method): boolean => (methodAccessFlags(method) & ACC_PUBLIC) !== 0;
export const isSyntheticMethod = (method: Java.Method): boolean => (methodAccessFlags(method) & ACC_SYNTHETIC) !== 0;
const isPrivateMethod = (method: Java.Method): boolean => (methodAccessFlags(method) & ACC_PRIVATE) !== 0;
export const isOverridableMethod = (method: Java.Method): boolean =>
  method.type === Java.MethodType.Instance && (methodAccessFlags(method) & (ACC_PRIVATE | ACC_FINAL)) === 0;
// Each class that implements an interface has a copy of its default methods, so a hook on the one of the interface never runs.
export const isHookable = (method: Java.Method): boolean => !isAbstractMethod(method) && (isStaticMethod(method) || !isInterface(method.holder));

export const parameterTypesOf = (method: Java.Method): string[] => method.argumentTypes.map((type) => type.className ?? type.name);

const classReferences = new WeakMap<Java.Wrapper, NativePointer>();

// A JNI global reference, shared by all hooks, as ART only has room for about 51,000. It is never deleted: the class loader keeps the
// class anyway.
export function classReferenceOf(type: Java.Wrapper): NativePointer {
  let reference = classReferences.get(type);
  if (!reference) classReferences.set(type, (reference = withClassHandle(type, newGlobalRef)));
  return reference;
}

const knownInterfaces = new WeakMap<Java.Wrapper, readonly Java.Wrapper[]>();

// Also those of its superclasses, and those that an interface extends.
export function interfacesOf(type: Java.Wrapper): readonly Java.Wrapper[] {
  let interfaces = knownInterfaces.get(type);
  if (!interfaces) {
    const direct = directInterfacesOf(type);
    const all = [...direct, ...[...direct, ...superclassesOf(type).slice(0, 1)].flatMap(interfacesOf)];
    knownInterfaces.set(type, (interfaces = [...new Map(all.map((each) => [String(each.$className), each])).values()]));
  }
  return interfaces;
}

function directInterfacesOf(type: Java.Wrapper): Java.Wrapper[] {
  return (classObjectOf(type).getInterfaces() as Java.Wrapper[]).flatMap((classObject) => {
    const name = String(classObject.getName());
    try {
      return [useUninitialized(classFactoryOf(classObject.getClassLoader()), name)];
    } catch (e) {
      logger.debug(`Couldn't read the interface '${logTypeName(name)}' of '${logTypeName(String(type.$className))}': ${e}`);
      return [];
    }
  });
}

export function ownOverloads(type: Java.Wrapper, name: string): Java.Method[] {
  const dispatcher: Java.MethodDispatcher | undefined = type[name];
  const className = String(type.$className);
  // Without the method, the dispatcher is the one of a superclass. The bridge adds a `valueOf()` of its own, which has no handle.
  return (dispatcher?.overloads ?? []).filter((method) => String(method.holder.$className) === className && !method.handle.isNull());
}

// What can be called on an object of the type, also if it has no code there. Of several methods with the same parameters, only the
// nearest, as it overrides the others.
export function membersNamed(type: Java.Wrapper, name: string): Java.Method[] {
  const members = new Map<string, Java.Method>();
  let error: unknown;
  const add = (owner: Java.Wrapper) => {
    try {
      // A bridge method can have the same parameters as the one that it calls, with another return type.
      for (const method of ownOverloads(owner, name).sort((a, b) => Number(isBridgeMethod(a)) - Number(isBridgeMethod(b)))) {
        const key = parameterTypesOf(method).join();
        // Only the superclass can call its private methods.
        if (!members.has(key) && (owner === type || !isPrivateMethod(method))) members.set(key, method);
      }
    } catch (e) {
      // E.g. as the app doesn't have the type of a parameter.
      if (owner === type) throw e;
      error ??= e;
    }
  };
  for (const owner of [type, ...superclassesOf(type)]) add(owner);
  // An abstract class doesn't have to repeat the methods of its interfaces.
  if (isAbstractType(type) || members.size === 0) interfacesOf(type).forEach(add);
  if (isInterface(type) && members.size === 0) add(Java.use(JAVA_OBJECT));
  if (members.size === 0 && error !== undefined) throw error;
  return [...members.values()];
}

// For a pattern. Without the methods of java.lang.Object, which every object has, and without constructors.
export function methodNamesOf(type: Java.Wrapper): Set<string> {
  const owners = [type, ...superclassesOf(type).filter((superclass) => !isObjectClass(superclass)), ...interfacesOf(type)];
  return new Set(owners.flatMap(ownMethodNames));
}

const knownMethodNames = new WeakMap<Java.Wrapper, readonly string[]>();

export function ownMethodNames(type: Java.Wrapper): readonly string[] {
  let names = knownMethodNames.get(type);
  if (!names) knownMethodNames.set(type, (names = declaredMembersOf(type).flatMap(({ name, isMethod }) => (isMethod ? [name] : []))));
  return names;
}
