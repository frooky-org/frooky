import Java from "frida-java-bridge";
import { formatHashCode } from "../../../shared/utils";
import { classFactoryOf } from "../javaClassFactories";
import { identityHashCode, JAVA_OBJECT } from "../jni";

const classCache = new Map<string, Java.Wrapper>();

export function useJavaClass(className: string): Java.Wrapper {
  let javaClass = classCache.get(className);
  if (!javaClass) {
    javaClass = Java.use(className);
    classCache.set(className, javaClass);
  }
  return javaClass;
}

export function useClassOf(instance: Java.Wrapper, className: string): Java.Wrapper {
  let javaClass = classCache.get(className);
  if (!javaClass) {
    try {
      javaClass = Java.use(className);
    } catch {
      const loader = Java.cast(instance, useJavaClass(JAVA_OBJECT)).getClass().getClassLoader();
      javaClass = classFactoryOf(loader).use(className);
    }
    classCache.set(className, javaClass);
  }
  return javaClass;
}

type CastWithOwnership = { cast(object: Java.Wrapper | NativePointer, javaClass: Java.Wrapper, owned: boolean): Java.Wrapper };

// Only valid as long as the reference of `object`. Java.cast() creates a global reference that Frida deletes later on its
// JS thread, and the app's threads wait for that: ~50 us per call on ARM64 emulators.
export function borrowAs(object: Java.Wrapper | NativePointer, className: string): Java.Wrapper {
  return (Java.classFactory as unknown as CastWithOwnership).cast(object, useJavaClass(className), false);
}

type ArrayType = { fromJni(handle: NativePointer, env: Java.Env, owned: boolean): Java.Wrapper };

// Only valid as long as `reference`, see borrowAs().
export function wrapPrimitiveArray(reference: NativePointer, type: string): Java.Wrapper {
  const classFactory = Java.classFactory as unknown as { _getType(typeName: string): ArrayType };
  return classFactory._getType(type).fromJni(reference, Java.vm.getEnv(), false);
}

// The JNI reference of a wrapped object, which arrays don't have.
export function objectHandle(value: Java.Wrapper): NativePointer | undefined {
  const handle: unknown = value.$h;
  return handle instanceof NativePointer ? handle : undefined;
}

export const handleOf = (value: Java.Wrapper | NativePointer): NativePointer => (value instanceof NativePointer ? value : value.$h);

// Use System.identityHashCode() instead of hashCode() to avoid running app code or changing on mutation.
export function javaIdentityHashCode(instance: Java.Wrapper | NativePointer): string {
  const handle = instance instanceof NativePointer ? instance : objectHandle(instance);
  if (handle) return formatHashCode(identityHashCode(handle));
  if (Array.isArray(instance)) throw new Error("Frida only passes the elements of an array of objects, not the array itself");
  return formatHashCode(useJavaClass("java.lang.System").identityHashCode(instance));
}
