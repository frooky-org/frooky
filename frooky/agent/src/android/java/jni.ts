import Java from "frida-java-bridge";
import type { SliceCounts } from "../../shared/decoders/framework/decoderArgs";
import { sliceBounds } from "../../shared/decoders/framework/decoderArgs";
import { runAsHookCode } from "../../shared/hook/hookCodeGuard";
import { logger } from "../../shared/logger";
import { artVersion } from "./artVersion";
import { addressOf, fieldIdOf, isReplacementOf, resolveArtMethod } from "./javaBridgeWorkarounds";

export const JAVA_OBJECT = "java.lang.Object";
export const JAVA_STRING = "java.lang.String";

// JNI functions called directly, for what every event needs: the Java bridge takes 3 to 10 times as long, as it looks up
// the method and wraps the result in each call.
type JniFunctions = {
  pushLocalFrame: NativeFunction<number, [NativePointer, number]>;
  popLocalFrame: NativeFunction<NativePointer, [NativePointer, NativePointer]>;
  deleteLocalRef: NativeFunction<void, [NativePointer, NativePointer]>;
  isAssignableFrom: NativeFunction<number, [NativePointer, NativePointer, NativePointer]>;
  isSameObject: NativeFunction<number, [NativePointer, NativePointer, NativePointer]>;
  getObjectClass: NativeFunction<NativePointer, [NativePointer, NativePointer]>;
  isInstanceOf: NativeFunction<number, [NativePointer, NativePointer, NativePointer]>;
  newString: NativeFunction<NativePointer, [NativePointer, NativePointer, number]>;
  getStringLength: NativeFunction<number, [NativePointer, NativePointer]>;
  getArrayLength: NativeFunction<number, [NativePointer, NativePointer]>;
  getObjectArrayElement: NativeFunction<NativePointer, [NativePointer, NativePointer, number]>;
  getStringRegion: NativeFunction<void, [NativePointer, NativePointer, number, number, NativePointer]>;
  // GetIntArrayRegion() and the like, by the type of the elements.
  arrayRegions: Record<string, NativeFunction<void, [NativePointer, NativePointer, number, number, NativePointer]>>;
  newWeakGlobalRef: NativeFunction<NativePointer, [NativePointer, NativePointer]>;
  deleteWeakGlobalRef: NativeFunction<void, [NativePointer, NativePointer]>;
  exceptionCheck: NativeFunction<number, [NativePointer]>;
};

export type JniEnv = {
  handle: NativePointer;
  findClass(name: string): NativePointer;
  newStringUtf(text: string): NativePointer;
  newGlobalRef(reference: NativePointer): NativePointer;
  newLocalRef(reference: NativePointer): NativePointer;
  deleteGlobalRef(reference: NativePointer): void;
  getMethodId(classRef: NativePointer, name: string, signature: string): NativePointer;
  // A method of frida-java-bridge's Env with this name, not a constructor signature.
  // oxlint-disable-next-line typescript/no-misused-new
  constructor(argTypes: string[]): NativeFunction<NativePointer, NativePointer[]>;
  getStaticMethodId(classRef: NativePointer, name: string, signature: string): NativePointer;
  staticVaMethod(returnType: string, argTypes: string[]): NativeFunction<number, NativePointer[]>;
  getClassName(classRef: NativePointer): string;
  throwIfExceptionPending(): void;
  exceptionClear(): void;
  newByteArray(length: number): NativePointer;
  setByteArrayRegion(array: NativePointer, start: number, length: number, bytes: NativePointer): void;
  fromReflectedMethod(method: NativePointer): NativePointer;
  vaMethod(returnType: string, argTypes: string[], options?: NativeFunctionOptions): NativeFunction<any, any[]>;
  getField(type: string): NativeFunction<any, NativePointer[]>;
};

let functions: JniFunctions | undefined;

// All threads share one function table. Index: https://docs.oracle.com/en/java/javase/21/docs/specs/jni/functions.html
export function jniFunctions(env: JniEnv): JniFunctions {
  if (functions) return functions;
  const table = env.handle.readPointer();
  const jniFunction = (index: number, returnType: NativeFunctionReturnType, argTypes: NativeFunctionArgumentType[]) =>
    new NativeFunction(table.add(index * Process.pointerSize).readPointer(), returnType, argTypes, { exceptions: "propagate" });
  return (functions = {
    isAssignableFrom: jniFunction(11, "uint8", ["pointer", "pointer", "pointer"]),
    pushLocalFrame: jniFunction(19, "int32", ["pointer", "int32"]),
    popLocalFrame: jniFunction(20, "pointer", ["pointer", "pointer"]),
    deleteLocalRef: jniFunction(23, "void", ["pointer", "pointer"]),
    isSameObject: jniFunction(24, "uint8", ["pointer", "pointer", "pointer"]),
    getObjectClass: jniFunction(31, "pointer", ["pointer", "pointer"]),
    isInstanceOf: jniFunction(32, "uint8", ["pointer", "pointer", "pointer"]),
    newString: jniFunction(163, "pointer", ["pointer", "pointer", "int32"]),
    getStringLength: jniFunction(164, "int32", ["pointer", "pointer"]),
    getArrayLength: jniFunction(171, "int32", ["pointer", "pointer"]),
    getObjectArrayElement: jniFunction(173, "pointer", ["pointer", "pointer", "int32"]),
    arrayRegions: Object.fromEntries(
      ["boolean", "byte", "char", "short", "int", "long", "float", "double"].map((type, i) => [
        type,
        jniFunction(199 + i, "void", ["pointer", "pointer", "int32", "int32", "pointer"]),
      ]),
    ),
    getStringRegion: jniFunction(220, "void", ["pointer", "pointer", "int32", "int32", "pointer"]),
    newWeakGlobalRef: jniFunction(226, "pointer", ["pointer", "pointer"]),
    deleteWeakGlobalRef: jniFunction(227, "void", ["pointer", "pointer"]),
    exceptionCheck: jniFunction(228, "uint8", ["pointer"]),
  } as unknown as JniFunctions);
}

let identityHashCodeOf: ((env: JniEnv, object: NativePointer) => number) | undefined;

// System.identityHashCode()
export function identityHashCode(object: NativePointer): number {
  const env: JniEnv = Java.vm.getEnv();
  if (!identityHashCodeOf) {
    const systemClass = env.newGlobalRef(env.findClass("java/lang/System"));
    const methodId = env.getStaticMethodId(systemClass, "identityHashCode", "(Ljava/lang/Object;)I");
    const callStaticIntMethod = env.staticVaMethod("int32", ["pointer"]);
    identityHashCodeOf = ({ handle }, instance) => callStaticIntMethod(handle, systemClass, methodId, instance);
  }
  return identityHashCodeOf(env, object);
}

// ART ends the app if a Java method is called through JNI while an exception is pending.
export function isExceptionPending(): boolean {
  const env: JniEnv = Java.vm.getEnv();
  return jniFunctions(env).exceptionCheck(env.handle) !== 0;
}

// The first `limit` characters of a java.lang.String and one more if it is longer, so that a caller sees that it is.
export function readJavaString(string: NativePointer, limit: number, env: JniEnv = Java.vm.getEnv()): string {
  const { getStringLength, getStringRegion } = jniFunctions(env);
  const length = getStringLength(env.handle, string);
  if (length === 0) return "";
  let count = Math.min(length, limit + 2);
  const characters = Memory.alloc(count * 2);
  getStringRegion(env.handle, string, 0, count, characters);
  // Frida can't read half a surrogate pair.
  if (count < length && (characters.add((count - 1) * 2).readU16() & 0xfc00) === 0xd800) count--;
  return readUtf16(characters, count);
}

const UNITS_PER_CALL = 4096;

// Frida stops at a NUL character, and throws for half a surrogate pair.
function readUtf16(characters: NativePointer, length: number): string {
  try {
    const text = characters.readUtf16String(length)!;
    if (text.length === length) return text;
  } catch (_) {}
  const units = new Uint16Array(characters.readByteArray(length * 2)!);
  let text = "";
  for (let i = 0; i < length; i += UNITS_PER_CALL) text += Reflect.apply(String.fromCharCode, null, units.subarray(i, i + UNITS_PER_CALL));
  return text;
}

type StackFunctions = { newThrowable: (env: JniEnv) => NativePointer; stackText: (env: JniEnv, throwable: NativePointer) => NativePointer };
let stackFunctions: StackFunctions | undefined;

function javaStackFunctions(env: JniEnv): StackFunctions {
  if (stackFunctions) return stackFunctions;
  const throwableClass = env.newGlobalRef(env.findClass("java/lang/Throwable"));
  const initId = env.getMethodId(throwableClass, "<init>", "()V");
  const newObject = env.constructor([]);
  const logClass = env.newGlobalRef(env.findClass("android/util/Log"));
  const textId = env.getStaticMethodId(logClass, "getStackTraceString", "(Ljava/lang/Throwable;)Ljava/lang/String;");
  const callStaticObjectMethod = env.staticVaMethod("pointer", ["pointer"]);
  return (stackFunctions = {
    newThrowable: ({ handle }) => newObject(handle, throwableClass, initId),
    stackText: ({ handle }, throwable) => callStaticObjectMethod(handle, logClass, textId, throwable) as unknown as NativePointer,
  });
}

// A global reference to a new Throwable, which holds the Java stack of this thread. The caller deletes it.
export function captureThrowable(): NativePointer {
  const env: JniEnv = Java.vm.getEnv();
  const throwable = javaStackFunctions(env).newThrowable(env);
  env.throwIfExceptionPending();
  const reference = env.newGlobalRef(throwable);
  jniFunctions(env).deleteLocalRef(env.handle, throwable);
  return reference;
}

// The stack as `Throwable.printStackTrace()` writes it.
export function stackTraceText(throwable: NativePointer): string {
  const env: JniEnv = Java.vm.getEnv();
  const text = javaStackFunctions(env).stackText(env, throwable);
  env.throwIfExceptionPending();
  try {
    return readJavaString(text, Infinity);
  } finally {
    jniFunctions(env).deleteLocalRef(env.handle, text);
  }
}

// DexFile.getClassNameList(). The bridge would read each of an app's many thousand names with its own JNI calls.
export function dexClassNames(dexFileClass: Java.Wrapper, cookie: Java.Wrapper): string[] {
  const env: JniEnv = Java.vm.getEnv();
  const { deleteLocalRef } = jniFunctions(env);
  const callStatic = (argTypes: string[], ...args: NativePointer[]): NativePointer => {
    const result = env.staticVaMethod("pointer", argTypes)(env.handle, ...args) as unknown as NativePointer;
    env.throwIfExceptionPending();
    return result;
  };
  const references: NativePointer[] = [];
  const local = (reference: NativePointer) => {
    references.push(reference);
    return reference;
  };
  try {
    const names = local(callStatic(["pointer"], dexFileClass.class.$h, dexFileClass.getClassNameList.overload("java.lang.Object").handle, cookie.$h));
    if (names.isNull()) return [];
    const stringClass = local(env.findClass("java/lang/String"));
    const join = env.getStaticMethodId(stringClass, "join", "(Ljava/lang/CharSequence;[Ljava/lang/CharSequence;)Ljava/lang/String;");
    const separator = local(env.newStringUtf("\n"));
    const text = readJavaString(local(callStatic(["pointer", "pointer"], stringClass, join, separator, names)), Infinity);
    return text === "" ? [] : text.split("\n");
  } finally {
    for (const reference of references) if (!reference.isNull()) deleteLocalRef(env.handle, reference);
  }
}

const classRefs = new Map<string, NativePointer>();

type KnownClass = { classRef: NativePointer; name: string };

// To compare an object with one of them takes ~0.3 us, and to ask for the name of its class ~7 us.
const MAX_RECENT_CLASSES = 8;

// The name of an object's class, or what `nameOf` makes of it. It keeps the last few classes, as the values of a hook mostly have one of
// these.
export class RuntimeClassName {
  // Replaced as a whole, as another thread can read it during the JNI calls.
  private recent: readonly KnownClass[] = [];

  constructor(private readonly nameOf = (className: string, _object: NativePointer): string => className) {}

  of(object: NativePointer): string {
    const env: JniEnv = Java.vm.getEnv();
    const { deleteLocalRef, isSameObject, getObjectClass } = jniFunctions(env);
    const objectClass = getObjectClass(env.handle, object);
    try {
      const { recent } = this;
      for (let i = 0; i < recent.length; i++) if (isSameObject(env.handle, objectClass, recent[i].classRef)) return recent[i].name;
      const className = env.getClassName(objectClass);
      const name = this.nameOf(className, object);
      let classRef = classRefs.get(className);
      if (!classRef) classRefs.set(className, (classRef = env.newGlobalRef(objectClass)));
      // Another class loader can have a class of the same name, whose name is looked up for each object.
      if (isSameObject(env.handle, objectClass, classRef)) this.recent = [{ classRef, name }, ...recent].slice(0, MAX_RECENT_CLASSES);
      return name;
    } finally {
      deleteLocalRef(env.handle, objectClass);
    }
  }
}

export type JniReturnType = "pointer" | "uint8" | "int8" | "uint16" | "int16" | "int32" | "int64" | "float" | "double" | "void";

type ResolvedMethod = { id: NativePointer; invoke: NativeFunction<any, any[]> };

// ART turns the faults of its implicit null checks into exceptions itself.
const CALL_OPTIONS: NativeFunctionOptions = { exceptions: "propagate" };

// Without what the method threw, as reading that takes longer than the call. So does creating an error for each one.
const METHOD_THREW = new Error("The method threw an exception");

// Calls an instance method without parameters, given as a java.lang.reflect.Method.
export function callerOf(method: NativePointer, returnType: JniReturnType): (object: NativePointer) => any {
  const env: JniEnv = Java.vm.getEnv();
  const resolved = { id: env.fromReflectedMethod(method), invoke: env.vaMethod(returnType, [], CALL_OPTIONS) };
  const { exceptionCheck } = jniFunctions(env);
  return (object) => {
    const env: JniEnv = Java.vm.getEnv();
    const result = resolved.invoke(env.handle, object, resolved.id);
    if (exceptionCheck(env.handle) !== 0) {
      env.exceptionClear();
      throw METHOD_THREW;
    }
    return result;
  };
}

export function isSameObject(a: NativePointer, b: NativePointer): boolean {
  const env: JniEnv = Java.vm.getEnv();
  return jniFunctions(env).isSameObject(env.handle, a, b) !== 0;
}

export function newGlobalRef(object: NativePointer): NativePointer {
  if (object.isNull()) return NULL;
  const env: JniEnv = Java.vm.getEnv();
  return env.newGlobalRef(object);
}

export function deleteGlobalRef(reference: NativePointer): void {
  if (reference.isNull()) return;
  const env: JniEnv = Java.vm.getEnv();
  env.deleteGlobalRef(reference);
}

export function isInstanceOf(object: NativePointer, classRef: NativePointer): boolean {
  const env: JniEnv = Java.vm.getEnv();
  return jniFunctions(env).isInstanceOf(env.handle, object, classRef) !== 0;
}

export function isAssignableFrom(subclassRef: NativePointer, classRef: NativePointer): boolean {
  const env: JniEnv = Java.vm.getEnv();
  return jniFunctions(env).isAssignableFrom(env.handle, subclassRef, classRef) !== 0;
}

// An instance method of a framework class or interface. Objects that it returns are local references.
export class JavaMethod<T = NativePointer> {
  private method?: ResolvedMethod;

  constructor(
    private readonly className: string,
    private readonly name: string,
    private readonly signature: string,
    private readonly returnType: JniReturnType = "pointer",
    private readonly argTypes: ("pointer" | "int32")[] = [],
  ) {}

  // Without `...args`, which takes QuickJS longer than the call itself.
  call(object: NativePointer, first?: NativePointer | number, second?: NativePointer | number): T {
    return this.callWith(Java.vm.getEnv(), object, first, second);
  }

  // For several calls in a row, as getEnv() looks up the thread each time.
  callWith(env: JniEnv, object: NativePointer, first?: NativePointer | number, second?: NativePointer | number): T {
    // ART ends the app if the object is null.
    if (object.isNull()) throw new Error(`${this.className}.${this.name}() called on null`);
    const { id, invoke } = (this.method ??= this.resolve(env));
    const { handle } = env;
    const argCount = this.argTypes.length;
    const result =
      argCount === 0 ? invoke(handle, object, id) : argCount === 1 ? invoke(handle, object, id, first) : invoke(handle, object, id, first, second);
    if (jniFunctions(env).exceptionCheck(handle) !== 0) env.throwIfExceptionPending();
    return result;
  }

  private resolve(env: JniEnv) {
    const classRef = env.findClass(this.className.replace(/\./g, "/"));
    env.throwIfExceptionPending();
    try {
      const id = env.getMethodId(classRef, this.name, this.signature);
      env.throwIfExceptionPending();
      return { id, invoke: env.vaMethod(this.returnType, this.argTypes, CALL_OPTIONS) };
    } finally {
      jniFunctions(env).deleteLocalRef(env.handle, classRef);
    }
  }
}

// An instance field of a framework class. An object that it returns is a local reference.
export class JavaField<T = NativePointer> {
  private field?: { id: NativePointer; get: NativeFunction<any, NativePointer[]> };

  constructor(
    private readonly className: string,
    private readonly name: string,
    private readonly type: JniReturnType = "pointer",
  ) {}

  read(object: NativePointer): T {
    const env: JniEnv = Java.vm.getEnv();
    const { id, get } = (this.field ??= { id: fieldIdOf(this.className, this.name), get: env.getField(this.type) });
    return get(env.handle, object, id);
  }
}

// Deletes the local references that `fn` creates.
export function inLocalFrame<T>(fn: () => T): T {
  const env: JniEnv = Java.vm.getEnv();
  const { pushLocalFrame, popLocalFrame } = jniFunctions(env);
  pushLocalFrame(env.handle, 16);
  try {
    return fn();
  } finally {
    popLocalFrame(env.handle, NULL);
  }
}

export function newWeakGlobalRef(object: NativePointer): NativePointer {
  const env: JniEnv = Java.vm.getEnv();
  return jniFunctions(env).newWeakGlobalRef(env.handle, object);
}

export function deleteWeakGlobalRef(reference: NativePointer): void {
  const env: JniEnv = Java.vm.getEnv();
  jniFunctions(env).deleteWeakGlobalRef(env.handle, reference);
}

export function withWeakReference<T>(object: NativePointer, use: (reference: NativePointer) => T): T {
  const reference = newWeakGlobalRef(object);
  try {
    return use(reference);
  } finally {
    deleteWeakGlobalRef(reference);
  }
}

const backtraceOf = new JavaField("java.lang.Throwable", "backtrace");
let hasKnownBacktrace: boolean | undefined;

// The addresses of the ArtMethods on the stack of a Throwable, innermost first, or undefined if ART keeps them in another
// way or the stack was read before, which clears them.
export function stackMethods(throwable: NativePointer): number[] | undefined {
  if (hasKnownBacktrace === undefined) {
    hasKnownBacktrace = findsKnownMethod();
    if (!hasKnownBacktrace) {
      logger.warn(
        `This build of ART (version ${artVersion() ?? "unknown"}) keeps the Java stack in another way, so frooky reads each one as text, and a callerFilter takes longer`,
      );
    }
  }
  return hasKnownBacktrace ? readStackMethods(throwable) : undefined;
}

// Whether a method that throws is on its stack, as other addresses would give a callerFilter wrong results.
export function findsKnownMethod(): boolean {
  return runAsHookCode(() => {
    try {
      const Optional = Java.use("java.util.Optional");
      const artMethod = resolveArtMethod(Optional.get.overload());
      let throwable: NativePointer | undefined;
      try {
        Optional.empty().get();
      } catch (e) {
        throwable = (e as { $h?: NativePointer }).$h;
      }
      if (!artMethod || !throwable || !hasObjectArray(throwable)) return false;
      const expected = addressOf(artMethod);
      const innermost = readStackMethods(throwable)?.[0];
      // The replacement, if a hook throws without calling the method.
      return innermost !== undefined && (innermost === expected || isReplacementOf(innermost, expected));
    } catch {
      return false;
    }
  });
}

// ART ends the app if something else is read as an array.
function hasObjectArray(throwable: NativePointer): boolean {
  const env: JniEnv = Java.vm.getEnv();
  const backtrace = backtraceOf.read(throwable);
  if (backtrace.isNull()) return false;
  try {
    return isInstanceOfClass(env, backtrace, "[Ljava/lang/Object;");
  } finally {
    jniFunctions(env).deleteLocalRef(env.handle, backtrace);
  }
}

// `backtrace` is an Object[] of a long[] with the methods and then their dex pcs, and the classes of the methods.
// https://cs.android.com/android/platform/superproject/main/+/main:art/runtime/thread.cc (BuildInternalStackTraceVisitor)
function readStackMethods(throwable: NativePointer): number[] | undefined {
  const env: JniEnv = Java.vm.getEnv();
  const { deleteLocalRef, getArrayLength, arrayRegions, getObjectArrayElement } = jniFunctions(env);
  const references: NativePointer[] = [];
  const local = (reference: NativePointer) => {
    references.push(reference);
    return reference;
  };
  try {
    const backtrace = local(backtraceOf.read(throwable));
    if (backtrace.isNull()) return undefined;
    if (getArrayLength(env.handle, backtrace) === 0) return undefined;
    const methodsAndPcs = local(getObjectArrayElement(env.handle, backtrace, 0));
    if (methodsAndPcs.isNull() || !isLongArray(env, methodsAndPcs)) return undefined;
    const count = getArrayLength(env.handle, methodsAndPcs) >> 1;
    if (count === 0) return [];
    const buffer = Memory.alloc(count * 8);
    arrayRegions.long(env.handle, methodsAndPcs, 0, count, buffer);
    const words = new Uint32Array(buffer.readByteArray(count * 8)!);
    const methods: number[] = new Array(count);
    // Without the tag that the upper 16 bits of an address can have, so that a number holds it exactly.
    for (let i = 0; i < count; i++) methods[i] = words[2 * i] + (words[2 * i + 1] & 0xffff) * 0x100000000;
    return methods;
  } catch (_) {
    return undefined;
  } finally {
    for (const reference of references) if (!reference.isNull()) deleteLocalRef(env.handle, reference);
  }
}

// What C code needs for stackMethods(), or undefined if this version of Android keeps the methods in another way.
export function throwableIds(): { classRef: NativePointer; init: NativePointer; backtrace: NativePointer } | undefined {
  const env: JniEnv = Java.vm.getEnv();
  const throwable = captureThrowable();
  try {
    if (!stackMethods(throwable)) return undefined;
  } finally {
    env.deleteGlobalRef(throwable);
  }
  const localRef = env.findClass("java/lang/Throwable");
  const classRef = env.newGlobalRef(localRef);
  jniFunctions(env).deleteLocalRef(env.handle, localRef);
  return { classRef, init: env.getMethodId(classRef, "<init>", "()V"), backtrace: fieldIdOf("java.lang.Throwable", "backtrace") };
}

// A global reference that keeps the classes on the stack of a Throwable loaded, also after the stack is read.
export function retainStackClasses(throwable: NativePointer): NativePointer {
  const env: JniEnv = Java.vm.getEnv();
  const backtrace = backtraceOf.read(throwable);
  const reference = env.newGlobalRef(backtrace);
  jniFunctions(env).deleteLocalRef(env.handle, backtrace);
  return reference;
}

function isInstanceOfClass(env: JniEnv, object: NativePointer, className: string): boolean {
  const classRef = env.findClass(className);
  env.throwIfExceptionPending();
  try {
    return isInstanceOf(object, classRef);
  } finally {
    jniFunctions(env).deleteLocalRef(env.handle, classRef);
  }
}

let longArrayClass: NativePointer | undefined;

function isLongArray(env: JniEnv, object: NativePointer): boolean {
  if (!longArrayClass) {
    const classRef = env.findClass("[J");
    longArrayClass = env.newGlobalRef(classRef);
    jniFunctions(env).deleteLocalRef(env.handle, classRef);
  }
  return isInstanceOf(object, longArrayClass);
}

const iteratorOf = new JavaMethod("java.lang.Iterable", "iterator", "()Ljava/util/Iterator;");
const hasNext = new JavaMethod<number>("java.util.Iterator", "hasNext", "()Z", "uint8");
const next = new JavaMethod("java.util.Iterator", "next", "()Ljava/lang/Object;");

// Runs `visit` for each index. The local references of several elements are deleted together, as a frame for each one takes
// longer than to read it.
function inFramesOfElements(count: number, visit: (index: number) => boolean): void {
  let index = 0;
  for (let goesOn = true; goesOn && index < count;) {
    const end = Math.min(index + ELEMENTS_PER_FRAME, count);
    goesOn = inLocalFrame(() => {
      while (index < end) if (!visit(index++)) return false;
      return true;
    });
  }
}

const ELEMENTS_PER_FRAME = 32;

// Visits up to `limit` elements, as local references which are only valid during the visit. Returns whether there are more.
export function visitElements(iterable: NativePointer, limit: number, visit: (element: NativePointer, env: JniEnv) => void): boolean {
  return inLocalFrame(() => {
    const env: JniEnv = Java.vm.getEnv();
    const iterator = iteratorOf.callWith(env, iterable);
    let hasMore = hasNext.callWith(env, iterator) !== 0;
    if (!hasMore) return false;
    inFramesOfElements(limit, () => {
      visit(next.callWith(env, iterator), env);
      return (hasMore = hasNext.callWith(env, iterator) !== 0);
    });
    return hasMore;
  });
}

const entrySet = new JavaMethod("java.util.Map", "entrySet", "()Ljava/util/Set;");
const getKey = new JavaMethod("java.util.Map$Entry", "getKey", "()Ljava/lang/Object;");
const getValue = new JavaMethod("java.util.Map$Entry", "getValue", "()Ljava/lang/Object;");

// Like visitElements(), for the entries of a map or of another object with a method that returns them.
export function visitEntries(
  map: NativePointer,
  limit: number,
  visit: (key: NativePointer, value: NativePointer) => void,
  entriesOf: JavaMethod = entrySet,
): boolean {
  return inLocalFrame(() =>
    visitElements(entriesOf.call(map), limit, (entry, env) => visit(getKey.callWith(env, entry), getValue.callWith(env, entry))),
  );
}

export function arrayLength(array: NativePointer): number {
  const env: JniEnv = Java.vm.getEnv();
  return jniFunctions(env).getArrayLength(env.handle, array);
}

export function readLongArrayPointers(array: NativePointer): NativePointer[] {
  if (array.isNull()) return [];
  const env: JniEnv = Java.vm.getEnv();
  const { getArrayLength, arrayRegions } = jniFunctions(env);
  const count = getArrayLength(env.handle, array);
  if (count <= 0) return [];
  const buffer = Memory.alloc(count * 8);
  arrayRegions.long(env.handle, array, 0, count, buffer);
  const pointers: NativePointer[] = new Array(count);
  for (let i = 0; i < count; i++) pointers[i] = buffer.add(i * 8).readPointer();
  return pointers;
}

export function visitArray(array: NativePointer, start: number, count: number, visit: (element: NativePointer) => void): void {
  const env: JniEnv = Java.vm.getEnv();
  const { getObjectArrayElement } = jniFunctions(env);
  inFramesOfElements(count, (i) => {
    visit(getObjectArrayElement(env.handle, array, start + i));
    return true;
  });
}

// What the elements of a primitive array hold in memory, up to `limit` of them.
function readRegion(array: NativePointer, type: string, size: number, limit: number, slice?: SliceCounts): [memory: ArrayBuffer, truncated: boolean] {
  const env: JniEnv = Java.vm.getEnv();
  const { getArrayLength, arrayRegions } = jniFunctions(env);
  const { start, end } = sliceBounds(slice, getArrayLength(env.handle, array));
  const length = end - start;
  const count = Math.min(length, limit);
  if (count === 0) return [new ArrayBuffer(0), length > 0];
  const buffer = Memory.alloc(count * size);
  arrayRegions[type](env.handle, array, start, count, buffer);
  return [buffer.readByteArray(count * size)!, length > count];
}

export function readByteArray(array: NativePointer, limit: number, slice?: SliceCounts): [bytes: Uint8Array, truncated: boolean] {
  const [bytes, truncated] = readRegion(array, "byte", 1, limit, slice);
  return [new Uint8Array(bytes), truncated];
}

// A long is a `bigint`, as a number can't hold all of them.
const ELEMENTS: Record<string, { size: number; read: (memory: ArrayBuffer) => unknown[] }> = {
  boolean: { size: 1, read: (memory) => Array.from(new Uint8Array(memory), (value) => value !== 0) },
  char: { size: 2, read: (memory) => Array.from(new Uint16Array(memory), (code) => String.fromCharCode(code)) },
  short: { size: 2, read: (memory) => Array.from(new Int16Array(memory)) },
  int: { size: 4, read: (memory) => Array.from(new Int32Array(memory)) },
  long: { size: 8, read: (memory) => Array.from(new BigInt64Array(memory)) },
  float: { size: 4, read: (memory) => Array.from(new Float32Array(memory)) },
  double: { size: 8, read: (memory) => Array.from(new Float64Array(memory)) },
};

// The elements of an array of a primitive type other than byte.
export function readPrimitiveArray(
  array: NativePointer,
  type: string,
  limit: number,
  slice?: SliceCounts,
): [elements: unknown[], truncated: boolean] {
  const { size, read } = ELEMENTS[type];
  const [memory, truncated] = readRegion(array, type, size, limit, slice);
  return [read(memory), truncated];
}

// Returns a local reference.
export function newByteArray(length: number): NativePointer {
  const env: JniEnv = Java.vm.getEnv();
  const array = env.newByteArray(length);
  env.throwIfExceptionPending();
  return array;
}

const toStringOf = new JavaMethod("java.lang.Object", "toString", "()Ljava/lang/String;");

// The toString() of an object, as long as readJavaString() reads it.
export function javaText(object: NativePointer, limit: number): string {
  return inLocalFrame(() => {
    const text = toStringOf.call(object);
    return text.isNull() ? "null" : readJavaString(text, limit);
  });
}
