import Java from "frida-java-bridge";
import type { DecodedException } from "../../shared/decoders/framework/decodedValue";
import { exceptionOfText, TypedValue } from "../../shared/decoders/framework/decodedValue";
import { useClassOf } from "../java/decoders/helpers/javaValues";
import { borrowAs, withClassHandle } from "../java/javaBridgeWorkarounds";
import { classFactoryOf } from "../java/javaClassFactories";
import { isHookable, membersNamed, parameterTypesOf } from "../java/javaTypes";
import {
  deleteWeakGlobalRef,
  identityHashCode,
  isInstanceOf,
  isSameObject,
  JAVA_OBJECT,
  javaText,
  newGlobalRef,
  newWeakGlobalRef,
  RuntimeClassName,
} from "../java/jni";
import { CONTINUATION } from "./kotlinMethods";

// What a `suspend` function returns if its result comes later.
const MARKER_CLASS = "kotlin.coroutines.intrinsics.CoroutineSingletons";
const FAILURE_CLASS = "kotlin.Result$Failure";

export const SUSPENDED_VALUE = new TypedValue(MARKER_CLASS, "COROUTINE_SUSPENDED");

export function isSuspendFunction(method: Java.Method): boolean {
  return method.returnType.className === JAVA_OBJECT && parameterTypesOf(method).at(-1) === CONTINUATION;
}

const classOfReturned = new RuntimeClassName();
const classOfResult = new RuntimeClassName();
const classOfThrown = new RuntimeClassName();

const handleOf = (value: any): NativePointer | undefined => (value?.$h instanceof NativePointer ? value.$h : undefined);

export function isSuspendedMarker(returnValue: unknown): boolean {
  const handle = handleOf(returnValue);
  return handle !== undefined && classOfReturned.of(handle) === MARKER_CLASS;
}

// The exception that a continuation gets instead of a result.
export function failureOf(result: any): DecodedException | undefined {
  const handle = handleOf(result);
  if (!handle || classOfResult.of(handle) !== FAILURE_CLASS) return undefined;
  const exception: Java.Wrapper = borrowAs(handle, useClassOf(result, FAILURE_CLASS)).exception.value;
  return exceptionOfText(classOfThrown.of(exception.$h), javaText(exception.$h, Infinity));
}

// How the objects of a class of continuations get a result.
export type ContinuationClass = {
  // Called with the result: invokeSuspend(Object) of what the compiler generates. It calls the function that waits for the result
  // in a loop, so their resumeWith(Object) isn't called for each one.
  resume: Java.Method;
  // Of the field `label`, whose highest bit is set while the compiler's code calls a function again to go on with it.
  labelId?: NativePointer;
};

type KnownClass = { classRef: NativePointer; continuationClass?: ContinuationClass };

const classOfContinuation = new RuntimeClassName();
// By name. Several class loaders can have a class of the same name.
const knownClasses = new Map<string, KnownClass[]>();

// Undefined if an app that was minified with R8 has other names for the classes of Kotlin.
export function continuationClassOf(continuation: unknown): ContinuationClass | undefined {
  const handle = handleOf(continuation);
  if (!handle) return undefined;
  const className = classOfContinuation.of(handle);
  const known = knownClasses.get(className)?.find(({ classRef }) => isInstanceOf(handle, classRef));
  if (known) return known.continuationClass;
  const added = findContinuationClass(handle, className);
  knownClasses.set(className, [...(knownClasses.get(className) ?? []), added]);
  return added.continuationClass;
}

function findContinuationClass(handle: NativePointer, className: string): KnownClass {
  const classObject: Java.Wrapper = borrowAs(handle, Java.use(JAVA_OBJECT)).getClass();
  const classRef = newGlobalRef(classObject.$h);
  try {
    const factory = classFactoryOf(classObject.getClassLoader());
    factory.use(MARKER_CLASS);
    const type = factory.use(className);
    const resume = ["invokeSuspend", "resumeWith"]
      .flatMap((name) => membersNamed(type, name))
      .find((method) => isHookable(method) && parameterTypesOf(method).join() === JAVA_OBJECT);
    return { classRef, ...(resume && { continuationClass: { resume, labelId: labelIdOf(type) } }) };
  } catch {
    return { classRef };
  }
}

function labelIdOf(type: Java.Wrapper): NativePointer | undefined {
  const env = Java.vm.getEnv();
  const id: NativePointer = withClassHandle(type, (classHandle) => env.getFieldId(classHandle, "label", "I"));
  env.exceptionClear();
  return id.isNull() ? undefined : id;
}

// Whether the call goes on with an earlier one. The code of the function makes the same check.
export function isResumed(continuation: Java.Wrapper, { labelId }: ContinuationClass): boolean {
  if (!labelId) return false;
  const env = Java.vm.getEnv();
  return env.getIntField(continuation.$h, labelId) < 0;
}

export type SuspendedCall<T> = {
  call: T;
  // Whether the function has returned without a result.
  isSuspended: boolean;
  readonly key: number;
  // Weak, as a coroutine that nothing continues is garbage.
  readonly continuation: NativePointer;
};

// The calls of `suspend` functions until their continuation gets the result, which can be on another thread, and before the function
// has returned.
export class SuspendedCalls<T> {
  private readonly byKey = new Map<number, SuspendedCall<T>[]>();
  // In the order of the calls.
  private readonly all = new Set<SuspendedCall<T>>();
  // Other threads run while take() compares in Java. ART ends the app if one of them deletes a reference that is compared next.
  private comparing = 0;
  private readonly unusedReferences: NativePointer[] = [];

  constructor(private readonly limit = 5000) {}

  get size(): number {
    return this.all.size;
  }

  add(continuation: NativePointer, call: T): SuspendedCall<T> {
    const key = identityHashCode(continuation);
    const suspended = { call, isSuspended: false, key, continuation: newWeakGlobalRef(continuation) };
    this.byKey.set(key, [...(this.byKey.get(key) ?? []), suspended]);
    this.all.add(suspended);
    return suspended;
  }

  // False if something else has taken it.
  remove(suspended: SuspendedCall<T>): boolean {
    if (!this.all.delete(suspended)) return false;
    const others = this.byKey.get(suspended.key)!.filter((other) => other !== suspended);
    if (others.length > 0) this.byKey.set(suspended.key, others);
    else this.byKey.delete(suspended.key);
    this.unusedReferences.push(suspended.continuation);
    this.deleteUnusedReferences();
    return true;
  }

  private deleteUnusedReferences(): void {
    if (this.comparing === 0) this.unusedReferences.splice(0).forEach(deleteWeakGlobalRef);
  }

  // Those that wait for the result of this continuation, the innermost call first.
  take(continuation: NativePointer): T[] {
    if (this.all.size === 0) return [];
    return this.waitingFor(continuation)
      .filter((suspended) => this.remove(suspended))
      .map(({ call }) => call)
      .reverse();
  }

  private waitingFor(continuation: NativePointer): SuspendedCall<T>[] {
    const key = identityHashCode(continuation);
    this.comparing++;
    try {
      return (this.byKey.get(key) ?? []).filter((suspended) => isSameObject(suspended.continuation, continuation));
    } finally {
      this.comparing--;
      this.deleteUnusedReferences();
    }
  }

  // The oldest ones beyond the limit, e.g. of coroutines that nothing continues.
  takeExcess(): T[] {
    const taken: T[] = [];
    for (const suspended of this.all) {
      if (this.all.size <= this.limit) break;
      if (suspended.isSuspended && this.remove(suspended)) taken.push(suspended.call);
    }
    return taken;
  }

  takeAll(): T[] {
    return [...this.all].filter((suspended) => suspended.isSuspended && this.remove(suspended)).map(({ call }) => call);
  }

  // Of those that wait for a result.
  get suspended(): T[] {
    return [...this.all].filter(({ isSuspended }) => isSuspended).map(({ call }) => call);
  }
}
