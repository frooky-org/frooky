import Java from "frida-java-bridge";
import type { CallCounts } from "../../shared/hook/retiredCalls";
import { getApi, getArtMethodSpec, getArtThreadFromEnv, makeArtClassLoaderVisitor } from "frida-java-bridge/lib/android.js";
import { sleepMilliseconds } from "../../shared/utils";
import {
  classObjectOf,
  countCalls,
  descriptorToClassName,
  enumerateLoadedClassNames,
  inEachSlot,
  inRunnableThread,
  installJavaHook,
  interpreterFunctions,
  loadJvmti,
  originalOf,
  publishInitializedClasses,
  readInNativeCode,
  repairAccessFlags,
  resolveArtMethod,
  RetiredReplacements,
  revertJavaHook,
  superclassesOf,
  waitForRunningGc,
  withInterpreterFunctions,
} from "./javaBridgeWorkarounds";

// Java.registerClass() writes a file, for which an app needs a folder of its own, and it changes the class loader.
function registerTestClass(spec: Java.ClassSpec): Java.Wrapper {
  const { loader } = Java.classFactory;
  Java.classFactory.cacheDir = `/data/data/${Java.use("android.app.ActivityThread").currentPackageName()}/cache`;
  const testClass = Java.registerClass(spec);
  (Java.classFactory as { loader: Java.Wrapper | null }).loader = loader;
  return testClass;
}

async function waitUntil(condition: () => boolean): Promise<void> {
  while (!condition()) await sleepMilliseconds(5);
}

const kAccNative = 0x0100;
const kAccPreCompiled = 0x00800000;
const kAccCompileDontBother = 0x02000000;
const kAccIntrinsic = 0x80000000;
const JAVA_MODIFIERS_MASK = 0xffff;

type Mangled = {
  _m: { hookedMethodId: NativePointer; replacementMethodId: NativePointer; interceptor?: { quickCodeAddress: NativePointer } | null };
};

// unhooks like JavaHookManager: an app thread can still be inside a hook the test reverts
const retiredReplacements = new RetiredReplacements();

// the access flags of an ArtMethod, at the offset frida-java-bridge uses
function accessFlagsOf(artMethod: NativePointer): number {
  return artMethod.add(getArtMethodSpec(Java.vm).offset.accessFlags).readU32() >>> 0;
}

describe("loadJvmti()", () => {
  it("creates the bridge's functions with options of its own only while the plugin loads", () => {
    const original = NativeFunction;
    const optionsOf: unknown[] = [];
    const recorded = new Proxy(original, {
      construct: (target, args) => {
        optionsOf.push(args[3]);
        return Reflect.construct(target, args);
      },
    });
    const scope = globalThis as unknown as { NativeFunction: NativeFunctionConstructor };
    const getpid = Module.getGlobalExportByName("getpid");
    let pid = 0;
    scope.NativeFunction = recorded;
    try {
      loadJvmti({
        get jvmti() {
          new NativeFunction(getpid, "int", [], { exceptions: "steal" });
          pid = new NativeFunction(getpid, "int", [])();
          return null;
        },
      });
      expect(NativeFunction).toBe(recorded);
    } finally {
      scope.NativeFunction = original;
    }

    expect(pid).toBe(Process.id);
    expect(optionsOf).toEqual([{ exceptions: "steal" }, { exceptions: "propagate" }]);
  });
});

describe("the array that a method with a generic parameter returns", () => {
  it("has the name of its type, so that the method can be called", () => {
    const Integer = Java.use("java.lang.Integer");
    const list = Java.use("java.util.ArrayList").$new();
    list.add(Integer.$new.overload("int").call(Integer, 7));
    const ArrayUtils = Java.use("com.android.internal.util.ArrayUtils");
    const convert: Java.Method = ArrayUtils.convertToIntArray.overload("java.util.List");

    expect(convert.returnType.className).toBe("[I");
    expect((convert.call(ArrayUtils, list) as unknown as number[])[0]).toBe(7);
  });
});

describe("array types of constructors with generic parameters", () => {
  it("have the names of the arrays, so that a hooked constructor with primitive arrays can be called", () => {
    const Spec = Java.use("android.security.keystore.KeyGenParameterSpec");
    const constructor: Java.Method = Spec.$init.overloads[0];
    const names = constructor.argumentTypes.map((type) => type.className!);
    expect(names).toContain("java.util.Set");
    expect(names).toContain("[Ljava.lang.String;");
    expect(names.filter((name) => /^\[L(\[|[a-z]+;)/.test(name))).toEqual([]);
    const Builder = Java.use("android.security.keystore.KeyGenParameterSpec$Builder");
    const replacementCalls: CallCounts = { inFlight: 0, finished: 0 };
    let calls = 0;
    installJavaHook(
      constructor,
      countCalls(replacementCalls, function (...args: any[]) {
        calls++;
        return constructor.apply(this, args);
      }),
    );
    try {
      expect(Builder.$new("alias", 4).build().getKeystoreAlias()).toBe("alias");
      expect(calls).toBe(1);
    } finally {
      retiredReplacements.revert(constructor, replacementCalls);
    }
  });
});

describe("repairAccessFlags()", () => {
  it("makes a hooked intrinsic and its replacement plain methods the JIT doesn't compile, until it is unhooked", () => {
    // an intrinsic on Android 15 to 17 that the app hardly calls
    const bitCount = Java.use("java.lang.Integer").bitCount.overload("int");
    const bitCountArtMethod = resolveArtMethod(bitCount);
    expect(bitCountArtMethod).not.toBeNull();
    if (!bitCountArtMethod) return;
    const flagsBefore = accessFlagsOf(bitCountArtMethod);
    expect((flagsBefore & kAccIntrinsic) >>> 0).toBe(kAccIntrinsic);
    const replacementCalls: CallCounts = { inFlight: 0, finished: 0 };
    let calls = 0;
    installJavaHook(
      bitCount,
      countCalls(replacementCalls, function (value: number): number {
        calls++;
        return bitCount.call(this, value);
      }),
    );
    try {
      repairAccessFlags(bitCount, "java.lang.Integer.bitCount");
      const { hookedMethodId, replacementMethodId } = (bitCount.implementation as unknown as Mangled)._m;
      const hookedFlags = accessFlagsOf(hookedMethodId);
      const replacementFlags = accessFlagsOf(replacementMethodId);
      expect((hookedFlags & (kAccIntrinsic | kAccCompileDontBother)) >>> 0).toBe(kAccCompileDontBother);
      expect(hookedFlags & JAVA_MODIFIERS_MASK).toBe(flagsBefore & JAVA_MODIFIERS_MASK);
      expect((replacementFlags & (kAccIntrinsic | kAccPreCompiled | kAccCompileDontBother | kAccNative)) >>> 0).toBe(
        kAccCompileDontBother | kAccNative,
      );

      const results = new Set<number>();
      for (let i = 0; i < 1000; i++) results.add(Java.use("java.lang.Integer").bitCount(0xff));
      expect([...results]).toEqual([8]);
      expect(calls).toBeGreaterThan(999);
    } finally {
      retiredReplacements.revert(bitCount, replacementCalls);
    }
    expect(accessFlagsOf(bitCountArtMethod)).toBe(flagsBefore);
  });
});

// 0: no GC seen, 1: a GC is held while it works, 2: it went on
const gcState = Memory.alloc(4);
// set by the test to let the held GC go on
const gcGo = Memory.alloc(4);
// kept alive for the whole file: the Interceptor may still touch a function after detach()
const gcHolder = new CModule(
  `
#include <glib.h>
#include <gum/guminterceptor.h>

extern volatile int gc_state;
extern volatile int gc_go;

void
on_enter (GumInvocationContext * ic)
{
  if (gc_state == 0)
  {
    gc_state = 1;
    while (!gc_go)
      g_usleep (1000);
    gc_state = 2;
  }
}
`,
  { gc_state: gcState, gc_go: gcGo },
);

// Called while the collector works: ConcurrentCopying, or MarkCompact, which Android uses where the kernel supports it.
const PROCESS_MARK_STACK_FUNCTIONS = [
  "_ZN3art2gc9collector17ConcurrentCopying16ProcessMarkStackEv",
  "_ZN3art2gc9collector11MarkCompact16ProcessMarkStackEv",
].flatMap((symbol) => Process.getModuleByName("libart.so").findSymbolByName(symbol) ?? []);

// Runs `fn` right after it lets a garbage collection go on that it held.
async function withHeldGc(fn: () => void): Promise<void> {
  gcState.writeInt(0);
  gcGo.writeInt(0);
  const callbacks = { onEnter: gcHolder.on_enter } as unknown as InvocationListenerCallbacks;
  const listeners = PROCESS_MARK_STACK_FUNCTIONS.map((address) => Interceptor.attach(address, callbacks));
  try {
    // SIGUSR1 makes ART's signal catcher thread collect garbage. The listeners are only committed once no thread runs
    // a JS callback, so until a GC runs into one.
    const kill = new NativeFunction(Process.getModuleByName("libc.so").getExportByName("kill"), "int", ["int", "int"]);
    const SIGUSR1 = 10;
    let lastSignal = 0;
    await waitUntil(() => {
      if (Date.now() - lastSignal > 500) {
        lastSignal = Date.now();
        kill(Process.id, SIGUSR1);
      }
      return gcState.readInt() !== 0;
    });
    // held until gcGo
    expect(gcState.readInt()).toBe(1);

    gcGo.writeInt(1);
    fn();
  } finally {
    gcGo.writeInt(1);
    listeners.forEach((listener) => listener.detach());
  }
}

const itWithGc = PROCESS_MARK_STACK_FUNCTIONS.length > 0 ? it : it.skip;

describe("waitForRunningGc()", () => {
  itWithGc(
    "returns once a running GC has finished",
    () =>
      withHeldGc(() => {
        expect(waitForRunningGc()).toBe(true);

        expect(gcState.readInt()).toBe(2);
      }),
    35_000,
  );
});

function readBytesHex(address: NativePointer, length: number): string {
  return Array.from(new Uint8Array(address.readByteArray(length)!))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

describe("installJavaHook() / revertJavaHook()", () => {
  it("shares one ArtQuickCodeInterceptor across methods with the same quickCode and survives FIFO revert", () => {
    const StrictMath = Java.use("java.lang.StrictMath");
    const quickCodeOffset = getArtMethodSpec(Java.vm).offset.quickCode;
    const libart = Process.getModuleByName("libart.so");
    const isInLibart = (addr: NativePointer) => addr.compare(libart.base) >= 0 && addr.compare(libart.base.add(libart.size)) < 0;

    const isJavaDebuggable = Boolean(Java.use("dalvik.system.VMRuntime").getRuntime().isJavaDebuggable());
    // Group native StrictMath(double)->double methods by their shared quickCode address.
    // Non-debuggable ART points them at an AOT art_jni_trampoline outside libart.so; debuggable ART may point them at libart.so's generic JNI bridge.
    const byQuickCode = new Map<string, { name: string; method: Java.Method; quickCode: NativePointer }[]>();
    const allByQuickCode = new Map<string, { name: string; method: Java.Method; quickCode: NativePointer }[]>();
    for (const name of ["sin", "cos", "tan", "exp", "log", "sqrt", "cbrt", "sinh", "cosh", "tanh"]) {
      const method = StrictMath[name].overload("double") as Java.Method;
      const artMethod = resolveArtMethod(method);
      if (!artMethod) continue;
      const quickCode = artMethod.add(quickCodeOffset).readPointer();
      const entry = { name, method, quickCode };
      const key = quickCode.toString();
      allByQuickCode.set(key, [...(allByQuickCode.get(key) ?? []), entry]);
      if (!isInLibart(quickCode)) {
        byQuickCode.set(key, [...(byQuickCode.get(key) ?? []), entry]);
      }
    }
    const group =
      [...byQuickCode.values()].find((entries) => entries.length >= 3) ??
      (isJavaDebuggable ? [...allByQuickCode.values()].find((entries) => entries.length >= 3) : undefined);
    expect(group).toBeDefined();
    if (!group) return;

    const [first, second, unhooked] = group;
    const quickCode = first.quickCode;
    const usesQuickCodeInterceptor = !isInLibart(quickCode);
    const originalBytes = readBytesHex(quickCode, 24);
    const firstCalls: CallCounts = { inFlight: 0, finished: 0 };
    const secondCalls: CallCounts = { inFlight: 0, finished: 0 };
    let firstCount = 0;
    let secondCount = 0;

    try {
      installJavaHook(
        first.method,
        countCalls(firstCalls, function (x: number): number {
          firstCount++;
          return first.method.call(this, x);
        }),
      );
      const patchedAfterFirst = readBytesHex(quickCode, 24);
      if (usesQuickCodeInterceptor) {
        expect((first.method.implementation as unknown as Mangled)._m.interceptor).not.toBeNull();
        expect(patchedAfterFirst).not.toBe(originalBytes);
      } else {
        expect((first.method.implementation as unknown as Mangled)._m.interceptor).toBeNull();
      }

      installJavaHook(
        second.method,
        countCalls(secondCalls, function (x: number): number {
          secondCount++;
          return second.method.call(this, x);
        }),
      );
      // second hook reuses the first hook's interceptor without double-patching the trampoline
      expect((second.method.implementation as unknown as Mangled)._m.interceptor).toBeNull();
      expect(readBytesHex(quickCode, 24)).toBe(patchedAfterFirst);

      expect(typeof StrictMath[first.name](0.5)).toBe("number");
      expect(typeof StrictMath[second.name](0.5)).toBe("number");
      expect(typeof StrictMath[unhooked.name](0.5)).toBe("number");
      expect(firstCount).toBe(1);
      expect(secondCount).toBe(1);

      // FIFO revert: reverting the first method keeps the shared interceptor active for the second
      revertJavaHook(first.method);
      expect(readBytesHex(quickCode, 24)).toBe(patchedAfterFirst);
      expect(typeof StrictMath[first.name](0.5)).toBe("number");
      expect(typeof StrictMath[second.name](0.5)).toBe("number");
      expect(typeof StrictMath[unhooked.name](0.5)).toBe("number");
      expect(firstCount).toBe(1);
      expect(secondCount).toBe(2);

      // Reverting the last method restores the exact original trampoline bytes
      revertJavaHook(second.method);
      expect(readBytesHex(quickCode, 24)).toBe(originalBytes);
      expect(typeof StrictMath[first.name](0.5)).toBe("number");
      expect(typeof StrictMath[second.name](0.5)).toBe("number");
      expect(typeof StrictMath[unhooked.name](0.5)).toBe("number");
      expect(firstCount).toBe(1);
      expect(secondCount).toBe(2);
    } finally {
      if (first.method.implementation !== null) revertJavaHook(first.method);
      if (second.method.implementation !== null) revertJavaHook(second.method);
    }
  });

  it("changes the code of a compiled method only while the other threads are suspended", () => {
    const list = Java.use("java.util.ArrayList").$new();
    const method = Java.use("java.util.ArrayList").hashCode.overload() as Java.Method;
    const quickCode = resolveArtMethod(method)!.add(getArtMethodSpec(Java.vm).offset.quickCode).readPointer();
    const code = () => readBytesHex(quickCode, 16);
    const api = getApi() as unknown as Record<string, (...args: unknown[]) => unknown>;
    const [suspend, resume] = ["art::ThreadList::SuspendAll", "art::ThreadList::ResumeAll"];
    const { [suspend]: suspendAll, [resume]: resumeAll } = api;
    const original = code();
    // At the start and at the end of each suspension.
    const observed: string[] = [];
    let hooked = "";
    api[suspend] = (...args) => (observed.push(code()), suspendAll(...args));
    api[resume] = (...args) => (observed.push(code()), resumeAll(...args));
    try {
      installJavaHook(method, () => 42);
      hooked = code();
      expect(list.hashCode()).toBe(42);
      revertJavaHook(method);
    } finally {
      Object.assign(api, { [suspend]: suspendAll, [resume]: resumeAll });
      if (method.implementation !== null) revertJavaHook(method);
    }
    expect(hooked).not.toBe(original);
    expect(code()).toBe(original);
    expect(observed.slice(-4)).toEqual([original, hooked, hooked, original]);
  });

  it("cleans up a half-installed replacement when setting implementation throws", () => {
    const method = Java.use("java.lang.Long").reverseBytes.overload("long").clone();
    const internal = method as Java.Method & { _r?: unknown };
    let failNextSet = true;
    Object.defineProperty(method, "implementation", {
      configurable: true,
      get() {
        return internal._r ?? null;
      },
      set(fn: Java.MethodImplementation | null) {
        if (fn !== null && failNextSet) {
          failNextSet = false;
          // Simulate frida-java-bridge setting `this._r` before `mangler.replace()` throws.
          internal._r = { _m: { hookedMethodId: method.handle, originalMethod: null, revert: () => {} } };
          throw new Error("patch failed");
        }
        delete (method as { implementation?: unknown }).implementation;
        method.implementation = fn;
      },
    });

    try {
      expect(() =>
        installJavaHook(method, function (x: unknown) {
          return method.call(this, x);
        }),
      ).toThrow("patch failed");
      expect(method.implementation).toBeNull();

      let hookedCalls = 0;
      installJavaHook(method, function (x: unknown) {
        hookedCalls++;
        return method.call(this, x);
      });
      expect(Java.use("java.lang.Long").reverseBytes(1).toString()).toBe("72057594037927936");
      expect(hookedCalls).toBe(1);
    } finally {
      delete (method as { implementation?: unknown }).implementation;
      if (method.implementation !== null) revertJavaHook(method);
    }
  });

  it("reads all of a method in native code, also of a larger one than before", () => {
    for (const size of [32, 8, 64]) {
      const method = Memory.alloc(size);
      const bytes = Array.from({ length: size }, (_, i) => (i * 7 + size) & 0xff);
      method.writeByteArray(bytes);

      expect(Array.from(new Uint8Array(readInNativeCode(method, size).readByteArray(size)!))).toEqual(bytes);
    }
  });

  it("retries after faulting in ArtMethod pointers when userfaultfd GC triggers a transient access violation", () => {
    const api = getApi() as ({ isUserfaultfdGcActive?: boolean } & Record<string, unknown>) | null;
    expect(api).not.toBeNull();
    if (!api) return;
    const originalUffd = api.isUserfaultfdGcActive;
    const method = Java.use("java.lang.Long").reverseBytes.overload("long").clone();
    const internal = method as Java.Method & { _r?: unknown };
    let attempts = 0;
    Object.defineProperty(method, "implementation", {
      configurable: true,
      get() {
        return internal._r ?? null;
      },
      set(fn: Java.MethodImplementation | null) {
        if (fn === null) {
          internal._r = undefined;
          return;
        }
        if (++attempts === 1) {
          internal._r = {
            _m: { hookedMethodId: method.handle, replacementMethodId: method.handle, originalMethod: null, revert: () => {} },
          };
          throw new Error(`access violation accessing ${method.handle}`);
        }
        delete (method as { implementation?: unknown }).implementation;
        method.implementation = fn;
      },
    });

    api.isUserfaultfdGcActive = true;
    try {
      let hookedCalls = 0;
      installJavaHook(method, function (x: unknown) {
        hookedCalls++;
        return method.call(this, x);
      });
      repairAccessFlags(method, "java.lang.Long.reverseBytes");
      expect(attempts).toBe(2);
      expect(Java.use("java.lang.Long").reverseBytes(1).toString()).toBe("72057594037927936");
      expect(hookedCalls).toBe(1);

      revertJavaHook(method);
      expect(method.implementation).toBeNull();
    } finally {
      api.isUserfaultfdGcActive = originalUffd;
      delete (method as { implementation?: unknown }).implementation;
      if (method.implementation !== null) revertJavaHook(method);
    }
  });

  it("copies a method in native code, where ART can handle the signal for memory that the garbage collector is moving", () => {
    const Target = registerTestClass({
      name: `com.frooky.test.CopiedTarget${Date.now()}`,
      methods: { twice: { returnType: "int", argumentTypes: ["int"], implementation: (x: number) => x * 2 } },
    });
    const method = Target.twice.overload("int") as Java.Method;
    const api = getApi() as { isUserfaultfdGcActive?: boolean };
    const memory = Memory as { copy: typeof Memory.copy };
    const [isUffdActive, { copy }] = [api.isUserfaultfdGcActive, memory];
    const copyInJs = fn((destination: NativePointer, source: NativePointer, size: number) => copy.call(Memory, destination, source, size));
    memory.copy = copyInJs;
    api.isUserfaultfdGcActive = true;
    try {
      installJavaHook(method, function (x: number) {
        return method.call(this, x) + 1;
      });

      // Of other sizes, e.g. the code that it writes.
      expect(copyInJs.mock.calls.map(([, , size]) => size)).not.toContain(getArtMethodSpec(Java.vm).size);
      expect(memory.copy).toBe(copyInJs);
      expect(Target.$new().twice(21)).toBe(43);
    } finally {
      revertJavaHook(method);
      memory.copy = copy;
      api.isUserfaultfdGcActive = isUffdActive;
    }
  });

  it("re-hooks boot and dynamically loaded methods while concurrent GCs run", async () => {
    const DynamicTarget = registerTestClass({
      name: `com.frooky.test.LinearAllocHookTarget${Date.now()}`,
      methods: {
        doubleValue: { returnType: "int", argumentTypes: ["int"], implementation: (x: number) => x * 2 },
      },
    });
    const dynamicInstance = DynamicTarget.$new();
    const dynamicMethod = DynamicTarget.doubleValue.overload("int") as Java.Method;
    const bootMethod = Java.use("java.lang.Long").reverseBytes.overload("long") as Java.Method;
    const kill = new NativeFunction(Process.getModuleByName("libc.so").getExportByName("kill"), "int", ["int", "int"]);
    const SIGUSR1 = 10;

    try {
      for (let round = 0; round < 8; round++) {
        kill(Process.id, SIGUSR1);
        let bootCalls = 0;
        let dynamicCalls = 0;
        installJavaHook(bootMethod, function (x: unknown) {
          bootCalls++;
          return bootMethod.call(this, x);
        });
        repairAccessFlags(bootMethod, "java.lang.Long.reverseBytes");
        installJavaHook(dynamicMethod, function (x: number) {
          dynamicCalls++;
          return dynamicMethod.call(this, x);
        });
        repairAccessFlags(dynamicMethod, `${DynamicTarget.$className}.doubleValue`);

        expect(Java.use("java.lang.Long").reverseBytes(1).toString()).toBe("72057594037927936");
        expect(dynamicInstance.doubleValue(21)).toBe(42);
        expect(bootCalls).toBe(1);
        expect(dynamicCalls).toBe(1);

        revertJavaHook(dynamicMethod);
        revertJavaHook(bootMethod);
        expect(bootMethod.implementation).toBeNull();
        expect(dynamicMethod.implementation).toBeNull();
        await sleepMilliseconds(5);
      }
    } finally {
      if (dynamicMethod.implementation !== null) revertJavaHook(dynamicMethod);
      if (bootMethod.implementation !== null) revertJavaHook(bootMethod);
    }
  }, 15_000);
});

describe("hooks of static methods", () => {
  it("stay when ART publishes that the class is initialized", () => {
    const loader = Java.use("dalvik.system.PathClassLoader").$new("/system/framework/android.test.base.jar", null);
    const Assert = Java.ClassFactory.get(loader).use("junit.framework.Assert");
    const format: Java.Method = Assert.format.overload("java.lang.String", "java.lang.Object", "java.lang.Object");
    let calls = 0;
    installJavaHook(format, function (...args: unknown[]) {
      calls++;
      return format.call(this, ...args);
    });
    try {
      publishInitializedClasses();

      expect(Assert.format("message", null, null)).toBe("message expected:<null> but was:<null>");
      // assertEquals() calls format().
      expect(() => Assert.assertEquals("message", "a", "b")).toThrow("message");
      expect(calls).toBe(2);
    } finally {
      revertJavaHook(format);
    }
  });
});

describe("descriptorToClassName()", () => {
  it("converts object, array, inner and primitive JNI descriptors to Class.getName() format", () => {
    expect(descriptorToClassName("Ljava/lang/String;")).toBe("java.lang.String");
    expect(descriptorToClassName("Lcom/example/Outer$Inner;")).toBe("com.example.Outer$Inner");
    expect(descriptorToClassName("[Ljava/lang/String;")).toBe("[Ljava.lang.String;");
    expect(descriptorToClassName("[[I")).toBe("[[I");
    expect(descriptorToClassName("[B")).toBe("[B");
    expect(descriptorToClassName("Z")).toBe("boolean");
    expect(descriptorToClassName("B")).toBe("byte");
    expect(descriptorToClassName("C")).toBe("char");
    expect(descriptorToClassName("S")).toBe("short");
    expect(descriptorToClassName("I")).toBe("int");
    expect(descriptorToClassName("J")).toBe("long");
    expect(descriptorToClassName("F")).toBe("float");
    expect(descriptorToClassName("D")).toBe("double");
    expect(descriptorToClassName("V")).toBe("void");
  });
});

describe("enumerateLoadedClassNames()", () => {
  it("enumerates loaded framework, array and primitive classes in Class.getName() format", () => {
    // ensure CRC32 and String[] are loaded
    void Java.use("java.util.zip.CRC32");
    void Java.array("java.lang.String", []);

    const names = new Set(enumerateLoadedClassNames());

    expect(names.size).toBeGreaterThan(500);
    expect(names).toContain("java.lang.String");
    expect(names).toContain("java.util.zip.CRC32");
    expect(names).toContain("[Ljava.lang.String;");
    expect(names).toContain("[B");
    expect(names).toContain("int");
    expect(names).toContain("boolean");
    // no raw `L...;` descriptors leaked through
    expect([...names].filter((name) => name.startsWith("L") && name.endsWith(";"))).toEqual([]);
  });
});

const IDLE_MS = 50;

// a static method that is neither native nor an intrinsic
function toBinaryString(): Java.Method {
  return Java.use("java.lang.Integer").toBinaryString.overload("int");
}

// hooks `method` with a replacement that counts its calls in the returned CallCounts
function hookCounted(method: Java.Method): CallCounts {
  const calls: CallCounts = { inFlight: 0, finished: 0 };
  installJavaHook(
    method,
    countCalls(calls, function (value: number): string {
      return method.call(this, value);
    }),
  );
  return calls;
}

describe("countCalls()", () => {
  it("counts a call as in flight while it runs and as finished once it returns or throws", () => {
    const calls: CallCounts = { inFlight: 0, finished: 0 };
    let inFlightDuringCall = -1;
    const implementation = countCalls(calls, function (fail: boolean) {
      inFlightDuringCall = calls.inFlight;
      if (fail) throw new Error("fails");
      return "returned";
    });

    expect(implementation.call(null as unknown as Java.Wrapper, false)).toBe("returned");
    expect(() => implementation.call(null as unknown as Java.Wrapper, true)).toThrow("fails");

    expect(inFlightDuringCall).toBe(1);
    expect(calls).toEqual({ inFlight: 0, finished: 2 });
  });
});

// CallCounts whose `checks` counts the idle checks of RetiredReplacements, which read `inFlight` once each.
// With `finishing`, every check sees one more finished call, as while threads keep leaving the replacement.
function observedCalls(inFlight = 0): CallCounts & { checks: number; finishing: boolean } {
  let finished = 0;
  const calls = {
    checks: 0,
    finishing: false,
    get inFlight() {
      calls.checks++;
      return inFlight;
    },
    set inFlight(value: number) {
      inFlight = value;
    },
    get finished() {
      if (calls.finishing) finished++;
      return finished;
    },
    set finished(value: number) {
      finished = value;
    },
  };
  return calls;
}

// until RetiredReplacements has checked `calls` `count` more times
function checksOf(calls: { checks: number }, count = 2): Promise<void> {
  const target = calls.checks + count;
  return waitUntil(() => calls.checks >= target);
}

describe("RetiredReplacements", () => {
  it("reverts the method and releases its replacement once no call has been in it for idleMs", async () => {
    const retired = new RetiredReplacements(IDLE_MS);
    const method = toBinaryString();
    const calls = hookCounted(method);
    expect(Java.use("java.lang.Integer").toBinaryString(5)).toBe("101");

    retired.revert(method, calls);

    expect(method.implementation).toBeNull();
    expect(retired.size).toBe(1);
    await waitUntil(() => retired.size === 0);
  });

  it("keeps a replacement while a call is in it", async () => {
    const retired = new RetiredReplacements(IDLE_MS);
    const method = toBinaryString();
    hookCounted(method);
    // a thread still inside the replacement, e.g. blocked in the original method
    const calls = observedCalls(1);

    retired.revert(method, calls);
    await checksOf(calls);
    expect(retired.size).toBe(1);

    calls.inFlight--;
    calls.finished++;
    await waitUntil(() => retired.size === 0);
  });

  it("keeps a replacement while calls keep finishing in it", async () => {
    const retired = new RetiredReplacements(IDLE_MS);
    const method = toBinaryString();
    hookCounted(method);
    // threads that ART routed to the replacement before the revert, finishing one after another
    const calls = observedCalls();
    calls.finishing = true;

    retired.revert(method, calls);
    await checksOf(calls);
    expect(retired.size).toBe(1);

    calls.finishing = false;
    await waitUntil(() => retired.size === 0);
  });

  it("releases what a replacement used once no call has been in it for idleMs, while the replacement stays installed", async () => {
    const retired = new RetiredReplacements(IDLE_MS);
    const calls = observedCalls(1);
    let released = 0;

    retired.releaseWhenIdle(calls, () => released++);
    await checksOf(calls);
    expect(released).toBe(0);

    calls.inFlight--;
    calls.finished++;
    await waitUntil(() => released > 0);
    expect(released).toBe(1);
    expect(retired.size).toBe(0);
  });
});

describe("classObjectOf()", () => {
  it("gives arrays also for a class of a class loader without a parent", () => {
    // A library of Android that apps don't have by default.
    const loader = Java.use("dalvik.system.PathClassLoader").$new("/system/framework/android.test.base.jar", null);
    const testSuite = Java.ClassFactory.get(loader).use("junit.framework.TestSuite");

    expect(() => testSuite.class.getInterfaces()).toThrow();
    expect(Array.from(classObjectOf(testSuite).getInterfaces(), (type: any) => type.getName())).toEqual(["junit.framework.Test"]);
  });
});

describe("superclassesOf()", () => {
  it("gives the superclasses, the nearest first, each with its own overloads", () => {
    const stream = Java.use("java.io.BufferedInputStream");

    const superclasses = superclassesOf(stream);

    expect(superclasses.map(({ $className }) => $className)).toEqual(["java.io.FilterInputStream", "java.io.InputStream", "java.lang.Object"]);
    expect(() => stream.read.overload("[B")).toThrow();
    expect(superclasses[0].read.overload("[B").holder.$className).toBe("java.io.FilterInputStream");
    expect(superclassesOf(stream)).toBe(superclasses);
    expect(superclassesOf(Java.use("java.lang.Object"))).toEqual([]);
  });
});

describe("inRunnableThread()", () => {
  it("runs fn in ART's runnable thread state and returns its result", () => {
    const thread = Java.vm.getEnv().handle.add(Process.pointerSize).readPointer();
    const stateBefore = thread.readU32() >>> 24;
    const stateInside = inRunnableThread(() => thread.readU32() >>> 24);
    const stateAfter = thread.readU32() >>> 24;

    expect(stateBefore).not.toBe(0);
    expect(stateInside).toBe(0);
    expect(stateAfter).toBe(stateBefore);
  });
});

const javaString = (text: string): Java.Wrapper =>
  Java.use("java.lang.String")
    .$new.overload("[C")
    .call(
      Java.use("java.lang.String"),
      Java.array(
        "char",
        [...Array(text.length).keys()].map((i) => text[i]),
      ),
    );

describe("a String that a hooked method takes and returns", () => {
  it("reaches the method and its caller unchanged, also with a NUL character or half a surrogate pair", () => {
    const stringClass = Java.use("java.lang.String").class;
    const Properties = Java.use("java.util.Properties");
    const getProperty: Java.Method = Properties.getProperty.overload("java.lang.String", "java.lang.String");
    // It passes and returns an Object, so only the hook converts the String.
    const reflected = Properties.class.getMethod("getProperty", Java.array("java.lang.Class", [stringClass, stringClass]));
    const properties = Properties.$new();
    const texts = ["", "plain", "Grüezi 世界 😀", "a\0b", "\0", "a\ud83db", "\ude00\ud83d", `${"x".repeat(9000)}\0\ud83d`];
    const seen: string[] = [];
    installJavaHook(getProperty, function (this: Java.Wrapper, key: string, defaultValue: string) {
      const returned = getProperty.call(this, key, defaultValue);
      seen.push(defaultValue, returned);
      return returned;
    });
    try {
      const unchanged = texts.map((text) => {
        const value = javaString(text);
        return Boolean(value.equals(reflected.invoke(properties, Java.array("java.lang.Object", [javaString("missing"), value]))));
      });

      expect(seen).toEqual(texts.flatMap((text) => [text, text]));
      expect(unchanged).toEqual(texts.map(() => true));
    } finally {
      revertJavaHook(getProperty);
    }
  });
});

describe("the constructor of an inner class with a generic parameter", () => {
  it("has the outer object as its first parameter, so that it still runs when it is hooked", () => {
    const EntryIterator = Java.use("java.util.TreeMap$EntryIterator");
    const map = Java.use("java.util.TreeMap").$new();
    map.put(javaString("key"), javaString("value"));
    const reflected = EntryIterator.class.getDeclaredConstructors()[0];
    reflected.setAccessible(true);
    const constructor: Java.Method = EntryIterator.$init.overloads[0];
    let calls = 0;
    installJavaHook(constructor, function (this: Java.Wrapper, ...args: any[]) {
      calls++;
      return constructor.apply(this, args);
    });
    try {
      const iterator = Java.cast(reflected.newInstance(Java.array("java.lang.Object", [map, map.getFirstEntry()])), Java.use("java.util.Iterator"));

      expect(constructor.argumentTypes.map((type) => type.className)).toEqual(["java.util.TreeMap", "java.util.TreeMap$TreeMapEntry"]);
      expect(String(iterator.next())).toBe("key=value");
      expect(calls).toBe(1);
    } finally {
      revertJavaHook(constructor);
    }
  });
});

describe("a parameter of a class that the app doesn't have", () => {
  // class MissingTypes {
  //   MissingTypes(Missing missing) {}
  //   static void send(List<String> values) {}
  //   static void send(List<String> values, Missing missing) {}
  // }
  const MISSING_TYPES_DEX =
    "ZGV4CjAzOQBqkW4yCdEklTRgbgWZSnV+sIrOqOfegF/gAwAAcAAAAHhWNBIAAAAAAAAAADQDAAASAAAAcAAAAAYAAAC4AAAABAAAANAAAAAAAAAAAAAAAAQAAAAAAQAAAQAAACABAACgAgAAQAEAAJgBAACbAQAAnwEAAKcBAACrAQAAsQEAANABAADnAQAAAwIAABcCAAArAgAAPQIAAE8CAABSAgAAVgIAAFsCAABhAgAAaAIAAAUAAAAGAAAABwAAAAgAAAAKAAAADAAAAAwAAAAFAAAAAAAAAA0AAAAFAAAAgAEAAA0AAAAFAAAAiAEAAA4AAAAFAAAAkAEAAAIAAQACAAAAAgACAA8AAAACAAMADwAAAAMAAAACAAAAAgAAAAAAAAADAAAAAAAAAP////8UAwAA8gIAAAAAAAACAAIAAQAAAAAAAAAEAAAAcBADAAAADgABAAEAAAAAAAAAAAABAAAADgAAAAIAAgAAAAAAAAAAAAEAAAAOAAAAAQAAAAEAAAABAAAABAAAAAIAAAAEAAEAASgAAilWAAY8aW5pdD4AAj47AAQ+OylWAB1MZGFsdmlrL2Fubm90YXRpb24vU2lnbmF0dXJlOwAVTGZyb29reS90ZXN0L01pc3Npbmc7ABpMZnJvb2t5L3Rlc3QvTWlzc2luZ1R5cGVzOwASTGphdmEvbGFuZy9PYmplY3Q7ABJMamF2YS9sYW5nL1N0cmluZzsAEExqYXZhL3V0aWwvTGlzdDsAEExqYXZhL3V0aWwvTGlzdDwAAVYAAlZMAANWTEwABHNlbmQABXZhbHVlAGh+fkQ4eyJiYWNrZW5kIjoiZGV4IiwiY29tcGlsYXRpb24tbW9kZSI6InJlbGVhc2UiLCJoYXMtY2hlY2tzdW1zIjpmYWxzZSwibWluLWFwaSI6MzEsInZlcnNpb24iOiI5LjMuMTYifQACAAEQHAQXABcLFwkXBAIAARAcBhcAFwsXCRcDFwYXAQAAAwAAgIAEwAIBCNgCAQjsAgEAAADSAgAAAQAAAOACAAAAAAAAAAAAAAIAAAAAAAAAAQAAAAQDAAACAAAADAMAAA4AAAAAAAAAAQAAAAAAAAABAAAAEgAAAHAAAAACAAAABgAAALgAAAADAAAABAAAANAAAAAFAAAABAAAAAABAAAGAAAAAQAAACABAAABIAAAAwAAAEABAAABEAAAAwAAAIABAAACIAAAEgAAAJgBAAAEIAAAAgAAANICAAAAIAAAAQAAAPICAAADEAAAAgAAAAQDAAAGIAAAAQAAABQDAAAAEAAAAQAAADQDAAA=";

  it("leaves out its overload of a method, and makes the constructors throw", () => {
    const bytes = Java.use("java.nio.ByteBuffer").wrap(Java.use("android.util.Base64").decode(MISSING_TYPES_DEX, 0));
    const loader = Java.use("dalvik.system.InMemoryDexClassLoader").$new(bytes, Java.use("java.lang.Object").class.getClassLoader());
    const MissingTypes = Java.ClassFactory.get(loader).use("frooky.test.MissingTypes");

    expect(MissingTypes.send.overloads.map((overload: Java.Method) => overload.argumentTypes.map((type) => type.className))).toEqual([
      ["java.util.List"],
    ]);
    expect(() => MissingTypes.$init).toThrow("java.lang.NoClassDefFoundError");
  });
});

describe("an exception without a text", () => {
  it("leaves a hooked method as it is, and is named by its class", () => {
    const RuntimeException = Java.use("java.lang.RuntimeException");
    const suffix = Date.now();
    const toStrings: Record<string, () => null> = {
      [`com.frooky.test.NullText${suffix}`]: () => null,
      [`com.frooky.test.ThrowingText${suffix}`]: () => {
        throw RuntimeException.$new("no text");
      },
    };
    const env = Java.vm.getEnv();

    for (const [name, implementation] of Object.entries(toStrings)) {
      const exception = registerTestClass({
        name,
        superClass: RuntimeException,
        methods: { toString: { returnType: "java.lang.String", argumentTypes: [], implementation } },
      }).$new();
      const Failing = registerTestClass({
        name: `${name}Method`,
        methods: {
          fail: {
            returnType: "void",
            argumentTypes: [],
            implementation: () => {
              throw exception;
            },
          },
        },
      });
      const fail: Java.Method = Failing.fail.overload();
      installJavaHook(fail, function (this: Java.Wrapper) {
        return fail.call(this);
      });
      let thrown: (Error & { $h: NativePointer }) | undefined;
      try {
        Failing.$new().fail();
      } catch (e) {
        thrown = e as Error & { $h: NativePointer };
      } finally {
        revertJavaHook(fail);
      }

      expect(thrown!.message).toBe(name);
      expect(env.isSameObject(thrown!.$h, exception.$h)).toBe(true);
    }
  });
});

describe("the functions of the interpreter that the first hook needs", () => {
  const art = (getApi() as unknown as { module: Module }).module;
  const listed = () => [...art.enumerateExports(), ...art.enumerateSymbols()].map(({ name, address }) => `${name} ${address}`);

  it("are all that the bridge finds in the list of all symbols", () => {
    const searched = listed().filter((symbol) => /^_ZN3art11interpreter6DoCallILb[01](ELb[01])?EEEbPNS_9ArtMethodE/.test(symbol));
    const found = interpreterFunctions(art).map(({ name, address }) => `${name} ${address}`);
    expect(searched.length).toBeGreaterThan(0);
    expect(new Set(found)).toEqual(new Set(searched));
  });

  it("are the only ones that the bridge lists while it installs the hook, also if that fails", () => {
    const all = listed().length;
    let whileInstalling: string[] = [];
    const install = () => {
      whileInstalling = listed();
      throw new Error("not installed");
    };
    expect(() => withInterpreterFunctions(install)).toThrow("not installed");
    expect(whileInstalling).toEqual(interpreterFunctions(art).map(({ name, address }) => `${name} ${address}`));
    expect(listed().length).toBe(all);
  });
});

describe("Java.enumerateClassLoadersSync()", () => {
  // In the upper bits of the first field of an art::Thread. https://cs.android.com/android/platform/superproject/main/+/main:art/runtime/thread.h
  const threadState = () => getArtThreadFromEnv(Java.vm.getEnv()).readU32() >>> 24;

  // What `observe` gives whenever ART suspends all threads.
  function atEachSuspension(observe: () => number): number[] {
    const api = getApi() as unknown as Record<string, (...args: unknown[]) => unknown>;
    const name = "art::ThreadList::SuspendAll";
    const suspendAll = api[name];
    const observed: number[] = [];
    api[name] = (...args) => {
      observed.push(observe());
      return suspendAll(...args);
    };
    try {
      expect(Java.enumerateClassLoadersSync().map(({ $className }) => $className)).toContain("dalvik.system.PathClassLoader");
    } finally {
      api[name] = suspendAll;
    }
    return observed;
  }

  it("doesn't suspend the other threads from a thread that counts as running, which another suspension would wait for", () => {
    const states = atEachSuspension(threadState);

    expect(states).toEqual([threadState()]);
    inRunnableThread(() => expect(states).not.toContain(threadState()));
  });

  itWithGc(
    "waits for a running GC before it suspends the other threads",
    () => withHeldGc(() => expect(atEachSuspension(() => gcState.readInt())).toEqual([2])),
    35_000,
  );
});

describe("inEachSlot()", () => {
  it("lets ART call the visitor in any slot", () => {
    const visited: string[] = [];
    const visitor = inEachSlot(makeArtClassLoaderVisitor((loader) => void visited.push(String(loader)))) as { handle: NativePointer };
    const vtable = visitor.handle.readPointer();

    for (let slot = 0; slot < 8; slot++) {
      new NativeFunction(vtable.add(slot * Process.pointerSize).readPointer(), "void", ["pointer", "pointer"])(visitor.handle, ptr(slot + 1));
    }

    expect(visited).toEqual(["0x1", "0x2", "0x3", "0x4", "0x5", "0x6", "0x7", "0x8"]);
  });
});

describe("an array class", () => {
  it("can be used, also as the type of a field", () => {
    expect(["[Ljava.lang.String;", "[I", "[[Ljava.lang.Object;"].map((name) => Java.use(name).class.getName())).toEqual([
      "[Ljava.lang.String;",
      "[I",
      "[[Ljava.lang.Object;",
    ]);
    const loader = Java.cast(Java.classFactory.loader as Java.Wrapper, Java.use("dalvik.system.BaseDexClassLoader"));
    expect(loader.pathList.value.dexElements.value.length).toBeGreaterThan(0);
  });
});

describe("originalOf()", () => {
  const isLocalReference = ({ $h }: Java.Wrapper): boolean => Number($h.and(3)) === 1;
  const textOf = (object: Java.Wrapper): string => Java.cast(object, Java.use("java.lang.Object")).toString();

  // What the code of the hook gets from the original method, and what its caller gets.
  function callHooked(
    className: string,
    methodName: string,
    overload: string[],
    call: (javaClass: Java.Wrapper) => any,
  ): { inHook: any; returned: any } {
    const javaClass = Java.use(className);
    const method: Java.Method = javaClass[methodName].overload(...overload);
    const original = originalOf(method);
    let inHook: any;
    installJavaHook(method, function (this: Java.Wrapper, ...args: any[]) {
      const returnValue = original(this, args);
      inHook = { isLocal: returnValue?.$h && isLocalReference(returnValue), text: returnValue?.$h ? textOf(returnValue) : String(returnValue) };
      return returnValue;
    });
    try {
      return { returned: call(javaClass), inHook };
    } finally {
      revertJavaHook(method);
    }
  }

  it("gives an object without a global reference, and the caller gets the object", () => {
    const point = Java.use("android.graphics.Point").$new(1, 2);

    const { inHook, returned } = callHooked("java.util.Vector", "firstElement", [], (vector) => {
      const points = vector.$new();
      points.add(point);
      return points.firstElement();
    });

    expect(inHook).toEqual({ isLocal: true, text: "Point(1, 2)" });
    expect(returned.equals(point)).toBe(true);
  });

  it("does the same for a static method", () => {
    const { inHook, returned } = callHooked("java.util.Collections", "singletonList", ["java.lang.Object"], (collections) =>
      collections.singletonList(Java.use("android.graphics.Point").$new(3, 4)),
    );

    expect(inHook).toEqual({ isLocal: true, text: "[Point(3, 4)]" });
    expect(textOf(returned)).toBe("[Point(3, 4)]");
  });

  it("does the same for an array of a primitive type", () => {
    const { inHook, returned } = callHooked("java.io.ByteArrayOutputStream", "toByteArray", [], (stream) => {
      const written = stream.$new();
      written.write(7);
      return written.toByteArray();
    });

    expect(inHook.isLocal).toBe(true);
    expect([returned.length, returned[0]]).toEqual([1, 7]);
  });

  it("gives texts, arrays of objects, null and numbers as the bridge does", () => {
    const language = callHooked("java.util.Locale", "getLanguage", [], (locale) => locale.$new("de").getLanguage());
    const names = callHooked("java.io.File", "list", [], (file) => file.$new("/proc/self/task/self").list());
    const countries = callHooked("java.util.Locale", "getISOCountries", [], (locale) => locale.getISOCountries());
    const capacity = callHooked("java.util.Vector", "capacity", [], (vector) => vector.$new(3).capacity());

    expect([language, names, capacity].map(({ inHook }) => inHook.text)).toEqual(["de", "null", "3"]);
    expect([language, names, capacity].map(({ returned }) => returned)).toEqual(["de", null, 3]);
    expect(countries.inHook.text).toBe(String(countries.returned));
    expect(countries.returned).toContain("CH");
  });
});
