import Java from "frida-java-bridge";
import type { Member } from "../../../../shared/decoders/framework/decoderTypes";
import { withClassOfHiddenFields } from "../../../../shared/decoders/framework/memberChoice";
import { cached } from "../../../../shared/utils";
import { classObjectOf, declaredMembersOf } from "../../javaBridgeWorkarounds";
import type { JniReturnType } from "../../jni";
import { callerOf, inLocalFrame, JAVA_OBJECT, JavaMethod, readJavaString } from "../../jni";
import { useClassObject, useJavaClass } from "./javaValues";

const PUBLIC = 0x1;
const BRIDGE = 0x40;

// getName() is `name`, isMock() is `mock` and getIV() is `IV`. hasAltitude() stays, as getAltitude() is `altitude`.
function propertyName(getter: string): string {
  const name = getter.replace(/^(get|is)(?=[A-Z])/, "");
  return name === getter || /^[A-Z][A-Z]/.test(name) ? name : name[0].toLowerCase() + name.slice(1);
}

// What a wildcard can call: getAndIncrement() counts, hasNext() can wait for input, the get() of a buffer moves its position,
// and `is*` would also find issueToken().
const isGetter = (name: string) =>
  /^(get|is|has)(?![a-z])/.test(name) && !/^(getAnd|getClass$|hasNext|get(Char|Short|Int|Long|Float|Double)?$)/.test(name);

const JNI_TYPES: Record<string, JniReturnType> = {
  boolean: "uint8",
  byte: "int8",
  char: "uint16",
  short: "int16",
  int: "int32",
  long: "int64",
  float: "float",
  double: "double",
};

function fromJni(raw: any, type: string): any {
  if (type === "boolean") return raw !== 0;
  return type === "char" ? String.fromCharCode(raw) : raw;
}

const reflected = (className: string, typeGetter: string) => ({
  name: new JavaMethod(className, "getName", "()Ljava/lang/String;"),
  type: new JavaMethod(className, typeGetter, "()Ljava/lang/Class;"),
  modifiers: new JavaMethod<number>(className, "getModifiers", "()I", "int32"),
});
const fieldOf = reflected("java.lang.reflect.Field", "getType");
const methodOf = reflected("java.lang.reflect.Method", "getReturnType");
const parameterCount = new JavaMethod<number>("java.lang.reflect.Executable", "getParameterCount", "()I", "int32");

type MemberFactory = (classRef: NativePointer, id: NativePointer) => Member<NativePointer> | undefined;

const fieldMember: MemberFactory = (classRef, id) => {
  const env = Java.vm.getEnv();
  const field = env.toReflectedField(classRef, id, 0);
  env.throwIfExceptionPending();
  const type: string = env.getClassName(fieldOf.type.call(field));
  const get = env.getField(JNI_TYPES[type] ?? "pointer");
  return {
    name: readJavaString(fieldOf.name.call(field), Infinity),
    type,
    read: (object) => fromJni(get(Java.vm.getEnv().handle, object, id), type),
  };
};

const methodMember: MemberFactory = (classRef, id) => {
  const env = Java.vm.getEnv();
  const method = env.toReflectedMethod(classRef, id, 0);
  const type: string = env.getClassName(methodOf.type.call(method));
  if (type === "void" || parameterCount.call(method) > 0) return undefined;
  const modifiers = methodOf.modifiers.call(method);
  // The compiler adds it next to a method that returns a subtype of what the overridden one returns.
  if ((modifiers & BRIDGE) !== 0) return undefined;
  const name = readJavaString(methodOf.name.call(method), Infinity);
  const isPublic = (modifiers & PUBLIC) !== 0;
  const call = callerOf(method, JNI_TYPES[type] ?? "pointer");
  return { name, label: propertyName(name), type, onlyByFullName: !isPublic || !isGetter(name), read: (object) => fromJni(call(object), type) };
};

function memberOf(classRef: NativePointer, id: NativePointer, create: MemberFactory): Member<NativePointer> | undefined {
  try {
    return inLocalFrame(() => create(classRef, id));
  } catch {
    // The app doesn't have the class of its type.
    return undefined;
  }
}

function instanceMembers(javaClass: Java.Wrapper, ofMethods: boolean, create: MemberFactory): Member<NativePointer>[] {
  const classObject = javaClass.class;
  try {
    return declaredMembersOf(javaClass).flatMap(({ name, isMethod, instanceIds }) => {
      if (isMethod !== ofMethods) return [];
      // ART can end the app if a thread reads this field during a garbage collection. get() waits for it.
      if (javaClass.$className === "java.lang.ref.Reference" && name === "referent") return [];
      return instanceIds.flatMap((id) => memberOf(classObject.$h, id, create) ?? []);
    });
  } finally {
    classObject.$dispose();
  }
}

function declaringClassesOf(className: string): Java.Wrapper[] {
  const classes = new Map<string, Java.Wrapper>();
  const add = (javaClass: Java.Wrapper) => {
    const name = javaClass.$className;
    if (classes.has(name) || name === JAVA_OBJECT) return;
    classes.set(name, javaClass);
    const classObject = classObjectOf(javaClass);
    const parents: (Java.Wrapper | null)[] = classObject.isInterface() ? classObject.getInterfaces() : [classObject.getSuperclass()];
    for (const parent of parents) if (parent !== null) add(useClassObject(parent));
  };
  add(useJavaClass(className));
  return [...classes.values()];
}

const byName = (members: Member<any>[]) => members.sort((a, b) => (a.name < b.name ? -1 : 1));

export const javaFields = cached((className) =>
  byName(
    withClassOfHiddenFields(
      declaringClassesOf(className).map((javaClass) => [javaClass.$className, instanceMembers(javaClass, false, fieldMember)]),
    ).flat(),
  ),
);

// An inherited method that a subclass overrides is the one of the subclass.
export const javaMethods = cached((className) => {
  const methods = new Map<string, Member<any>>();
  for (const method of declaringClassesOf(className).flatMap((javaClass) => instanceMembers(javaClass, true, methodMember))) {
    if (!methods.has(method.name)) methods.set(method.name, method);
  }
  return byName([...methods.values()]);
});

// What every object has. Not in the list above, as it says nothing about a class.
const methodsOfObject = cached(() => instanceMembers(useJavaClass(JAVA_OBJECT), true, methodMember));

export const inheritedFromObject = (name: string): Member<any> | undefined =>
  ["getClass", "hashCode", "toString"].includes(name) ? methodsOfObject("").find((method) => method.name === name) : undefined;
