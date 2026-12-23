import Java from "frida-java-bridge";
import type { Member } from "../../../shared/decoders/valueReader";
import { cached } from "../../../shared/utils";
import type { JniReturnType } from "../jni";
import { callerOf, inLocalFrame, JAVA_OBJECT, JavaMethod, readJavaString } from "../jni";
import { useJavaClass } from "./javaValues";

const PUBLIC = 0x1;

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
  const type: string = env.getClassName(fieldOf.type.call(field));
  const get = env.getField(JNI_TYPES[type] ?? "pointer");
  return {
    name: readJavaString(fieldOf.name.call(field), Infinity),
    type,
    read: (object) => fromJni(get(Java.vm.getEnv().handle, object, id), type),
  };
};

const getterMember: MemberFactory = (classRef, id) => {
  const env = Java.vm.getEnv();
  const method = env.toReflectedMethod(classRef, id, 0);
  const type: string = env.getClassName(methodOf.type.call(method));
  if (type === "void" || parameterCount.call(method) > 0) return undefined;
  const name = readJavaString(methodOf.name.call(method), Infinity);
  const isPublic = (methodOf.modifiers.call(method) & PUBLIC) !== 0;
  const call = callerOf(method, JNI_TYPES[type] ?? "pointer");
  return { name, label: propertyName(name), type, onlyByFullName: !isPublic || !isGetter(name), read: (object) => fromJni(call(object), type) };
};

// Android hides private fields of its classes from reflection, but not from the bridge, whose model of a class has
// `f:i<id>` for a field and `m:i<id>:s<id>` for the overloads of a method, with `s` for static.
function instanceMembers(className: string, kind: "f" | "m", create: MemberFactory): Member<NativePointer>[] {
  const javaClass = useJavaClass(className);
  const model = javaClass.$l;
  const classObject = javaClass.class;
  try {
    return (model.list() as string[]).flatMap((key) => {
      const [memberKind, ...ids] = (model.find(key) as string).split(":");
      if (memberKind !== kind || key.startsWith("<")) return []; // <init> is a constructor.
      // ART can end the app if a thread reads this field during a garbage collection. get() waits for it.
      if (className === "java.lang.ref.Reference" && key === "referent") return [];
      return ids.filter((id) => id[0] === "i").flatMap((id) => inLocalFrame(() => create(classObject.$h, ptr(id.slice(1)))) ?? []);
    });
  } finally {
    classObject.$dispose();
  }
}

const nameOf = (javaClass: Java.Wrapper): string => Java.vm.getEnv().getClassName(javaClass.$h);

function declaringClassesOf(className: string): string[] {
  const names: string[] = [];
  const add = (javaClass: Java.Wrapper) => {
    const name = nameOf(javaClass);
    if (names.includes(name) || name === JAVA_OBJECT) return;
    names.push(name);
    const parents: (Java.Wrapper | null)[] = javaClass.isInterface() ? javaClass.getInterfaces() : [javaClass.getSuperclass()];
    for (const parent of parents) if (parent !== null) add(parent);
  };
  add(useJavaClass(className).class);
  return names;
}

function membersOf(className: string, kind: "f" | "m", create: MemberFactory): Member<any>[] {
  const byName = new Map<string, Member<any>>();
  for (const member of declaringClassesOf(className).flatMap((name) => instanceMembers(name, kind, create))) {
    if (!byName.has(member.name)) byName.set(member.name, member);
  }
  return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

export const javaFields = cached((className) => membersOf(className, "f", fieldMember));
export const javaGetters = cached((className) => membersOf(className, "m", getterMember));
