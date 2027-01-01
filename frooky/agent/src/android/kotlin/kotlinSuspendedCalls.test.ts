import Java from "frida-java-bridge";
import { jniFunctions, newGlobalRef } from "../java/jni";
import { continuationClassOf, failureOf, isResumed, isSuspendedMarker, isSuspendFunction, SuspendedCalls } from "./kotlinSuspendedCalls";

// Java.registerClass() writes a file, for which an app needs a folder of its own, and it changes the class loader.
function registerTestClass(spec: Java.ClassSpec): Java.Wrapper {
  const { loader } = Java.classFactory;
  Java.classFactory.cacheDir = `/data/data/${Java.use("android.app.ActivityThread").currentPackageName()}/cache`;
  const testClass = Java.registerClass(spec);
  (Java.classFactory as { loader: Java.Wrapper | null }).loader = loader;
  return testClass;
}

const objectMethod = { returnType: "java.lang.Object", argumentTypes: ["java.lang.Object"], implementation: () => null };
const resumeWith = { returnType: "void", argumentTypes: ["java.lang.Object"], implementation: () => {} };
const getContext = { returnType: "kotlin.coroutines.CoroutineContext", argumentTypes: [], implementation: () => null };

const newContinuation = (name: string, spec: Partial<Java.ClassSpec>): Java.Wrapper =>
  registerTestClass({
    name: `frooky.test.${name}${Date.now()}`,
    implements: [Java.use("kotlin.coroutines.Continuation")],
    ...spec,
    methods: { resumeWith, getContext, ...spec.methods },
  }).$new();

const marker = (): Java.Wrapper => Java.use("kotlin.coroutines.intrinsics.CoroutineSingletons").COROUTINE_SUSPENDED.value;

describe("isSuspendFunction()", () => {
  it("is true for a method that takes a continuation at the end and returns an object", () => {
    const method = (returnType: string, argumentTypes: string[]) => ({ returnType, argumentTypes, implementation: () => null });
    const Continuation = "kotlin.coroutines.Continuation";
    const type = registerTestClass({
      name: `frooky.test.Signatures${Date.now()}`,
      methods: {
        suspending: method("java.lang.Object", ["int", Continuation]),
        returnsText: method("java.lang.String", ["int", Continuation]),
        takesItFirst: method("java.lang.Object", [Continuation, "int"]),
        takesNothing: method("java.lang.Object", []),
      },
    });

    const suspending = ["suspending", "returnsText", "takesItFirst", "takesNothing"].filter((name) => isSuspendFunction(type[name].overloads[0]));

    expect(suspending).toEqual(["suspending"]);
  });
});

describe("isSuspendedMarker()", () => {
  it("is true only for COROUTINE_SUSPENDED", () => {
    const values = [marker(), Java.use("java.lang.Object").$new(), "text", null, undefined];

    expect(values.map(isSuspendedMarker)).toEqual([true, false, false, false, false]);
  });
});

describe("failureOf()", () => {
  it("reads the exception of a failed call", () => {
    const failure = Java.use("kotlin.Result$Failure").$new(Java.use("java.io.IOException").$new("no network"));

    expect(failureOf(failure)).toEqual({ type: "java.io.IOException", value: "no network" });
  });

  it("is undefined for a result", () => {
    expect([failureOf(Java.use("java.lang.Object").$new()), failureOf("text"), failureOf(null)]).toEqual([undefined, undefined, undefined]);
  });
});

describe("continuationClassOf()", () => {
  it("finds invokeSuspend() of what the compiler generates, and resumeWith() of any other continuation", () => {
    const generated = newContinuation("Generated", { fields: { label: "int" }, methods: { invokeSuspend: objectMethod } });
    const other = newContinuation("Other", {});

    expect(continuationClassOf(generated)!.resume.methodName).toBe("invokeSuspend");
    expect(continuationClassOf(other)!.resume.methodName).toBe("resumeWith");
    expect(continuationClassOf(generated)).toBe(continuationClassOf(generated));
  });

  it("is undefined for a class whose class loader doesn't have the classes of Kotlin", () => {
    expect(continuationClassOf(Java.use("java.lang.Object").$new())).toBeUndefined();
    expect(continuationClassOf(null)).toBeUndefined();
  });
});

describe("isResumed()", () => {
  it("is true while the highest bit of the label is set", () => {
    const generated = newContinuation("Labelled", { fields: { label: "int" }, methods: { invokeSuspend: objectMethod } });
    const resumed = [0, 1, -0x80000000, -0x7fffffff].map((label) => {
      generated.label.value = label;
      return isResumed(generated, continuationClassOf(generated)!);
    });

    expect(resumed).toEqual([false, false, true, true]);
  });

  it("is false for a continuation without a label", () => {
    const other = newContinuation("Unlabelled", {});

    expect(isResumed(other, continuationClassOf(other)!)).toBe(false);
  });
});

describe("SuspendedCalls", () => {
  const newObject = (): NativePointer => newGlobalRef(Java.use("java.lang.Object").$new().$h);

  it("returns the calls that wait for one continuation once, the last one first", () => {
    const calls = new SuspendedCalls<string>();
    const [first, second] = [newObject(), newObject()];
    calls.add(first, "outer");
    calls.add(second, "other");
    calls.add(first, "inner");

    expect(calls.take(first)).toEqual(["inner", "outer"]);
    expect(calls.take(first)).toEqual([]);
    expect(calls.take(second)).toEqual(["other"]);
    expect(calls.size).toBe(0);
  });

  it("removes a call only if nothing else took it", () => {
    const calls = new SuspendedCalls<string>();
    const continuation = newObject();
    const [taken, removed] = [calls.add(continuation, "taken"), calls.add(newObject(), "removed")];
    calls.take(continuation);

    expect([calls.remove(taken), calls.remove(removed), calls.remove(removed)]).toEqual([false, true, false]);
  });

  it("deletes no reference while it compares them, also if another thread takes all calls meanwhile", () => {
    const calls = new SuspendedCalls<string>();
    const continuation = newObject();
    for (const call of ["outer", "inner"]) calls.add(continuation, call).isSuspended = true;
    const jni = jniFunctions(Java.vm.getEnv()) as unknown as Record<string, (...args: unknown[]) => unknown>;
    const { isSameObject, deleteWeakGlobalRef } = jni;
    const order: string[] = [];
    let takenByOther: string[] = [];
    jni.isSameObject = () => {
      if (order.length === 0) takenByOther = calls.takeAll();
      return order.push("compare");
    };
    jni.deleteWeakGlobalRef = (...args) => {
      order.push("delete");
      return deleteWeakGlobalRef(...args);
    };
    try {
      expect(calls.take(continuation)).toEqual([]);
    } finally {
      Object.assign(jni, { isSameObject, deleteWeakGlobalRef });
    }
    expect(takenByOther).toEqual(["outer", "inner"]);
    expect(order).toEqual(["compare", "compare", "delete", "delete"]);
  });

  it("gives up the oldest suspended calls beyond the limit", () => {
    const calls = new SuspendedCalls<number>(2);
    const added = [0, 1, 2, 3].map((call) => calls.add(newObject(), call));
    for (const suspended of added.slice(1)) suspended.isSuspended = true;

    expect(calls.takeExcess()).toEqual([1, 2]);
    expect(calls.takeExcess()).toEqual([]);
    expect(calls.takeAll()).toEqual([3]);
    expect(calls.size).toBe(1);
  });
});
