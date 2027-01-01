import Java from "frida-java-bridge";
import { nativeStackFrames } from "../shared/gum/nativeStackTrace";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../shared/defaultValues";
import type { CallerFilter, HookSettings } from "../shared/frookySettings";
import { normalizeInputParams } from "../shared/input/inputDecodableTypes";
import { normalizeJavaHook } from "../shared/input/inputJavaHookCollection";
import type { AgentContext } from "../shared/hook/agentContext";
import { logger } from "../shared/logger";
import { enterHookCode, leaveHookCode } from "../shared/hook/hookCodeGuard";
import type { NativeHook } from "../shared/native/hook/nativeHook";
import type { NativeHookEvent } from "../shared/native/hook/nativeHookEvent";
import { NativeHookManager } from "../shared/native/hook/nativeHookManager";
import type { UnsafeContext } from "../shared/platformStackTrace";
import { installJavaHook, revertJavaHook } from "./java/javaBridgeWorkarounds";
import { isExceptionPending } from "./java/jni";
import { FilterMismatchError, sleepMilliseconds } from "../shared/utils";
import { AndroidStackTrace, areStacksRead, currentStackNumber, formatJavaFrames, formatStackTraceElement, readJavaStack } from "./androidStackTrace";

// A new hook only takes effect once no thread runs a JavaScript callback, so call until it fires.
async function untilHooked(call: () => void, fired: () => boolean): Promise<void> {
  while (!fired()) {
    call();
    await sleepMilliseconds(5);
  }
}

async function waitUntil(condition: () => boolean): Promise<void> {
  while (!condition()) await sleepMilliseconds(5);
}

// runs fn on the app's main thread, which always has a java stack (the Looper frames)
function onMainThread<T>(fn: () => T): Promise<T> {
  return new Promise((resolve, reject) =>
    Java.scheduleOnMainThread(() => {
      try {
        resolve(fn());
      } catch (e) {
        reject(e);
      }
    }),
  );
}

// what fn throws on the main thread, or undefined
function thrownBy(fn: () => unknown): Promise<unknown> {
  return onMainThread(fn).then(
    () => undefined,
    (e) => e,
  );
}

// kept alive for the whole file: the Interceptor may still touch a function after detach()
const cm = new CModule("int identity (int n) { return n; }");
const settings: HookSettings = DEFAULT_HOOK_SETTINGS;

type Variant = { unsafeContext?: UnsafeContext; callerFilter?: CallerFilter };

type HookResult = { built: unknown[]; native: string[]; fuzzy: string[] };

// calls a native function and returns what build() produced (or threw) for each variant, and what
// nativeStackFrames() produced with and without the accurate backtracer, all from inside the same hook call
async function buildInNativeHook(limit: number, variants: Variant[] = [{}]): Promise<HookResult> {
  let result: HookResult | undefined;
  const listener = Interceptor.attach(cm.identity, {
    onEnter() {
      const built = variants.map(({ unsafeContext, callerFilter = null }) => {
        try {
          return AndroidStackTrace.build(
            { ...settings, maxStackFrames: limit, nativeStackTrace: true, javaStackTrace: true, callerFilter },
            { ctx: this.context, unsafeContext, isJavaHook: true },
          );
        } catch (e) {
          return e;
        }
      });
      result = { built, native: nativeStackFrames(this.context, limit), fuzzy: nativeStackFrames(this.context, limit, true) };
    },
  });
  try {
    // The hook runs Java code, and ART must get the signals it raises there: Frida's default mode takes them.
    const identity = new NativeFunction(cm.identity, "int", ["int"], { exceptions: "propagate" });
    await untilHooked(
      () => identity(1),
      () => result !== undefined,
    );
  } finally {
    listener.detach();
  }
  return result ?? { built: [], native: [], fuzzy: [] };
}

// one hook for the whole file: attaching to the same function again after a detach can take a long
// time to be committed
describe("AndroidStackTrace.build() of a native hook in an unsafe context", () => {
  it("captures no frames on a small stack, only fuzzy native frames while another thread is in the linker, and no Java frames before the app is ready", async () => {
    await onMainThread(() => AndroidStackTrace.prepare?.());
    const { built, native, fuzzy } = await buildInNativeHook(4, [
      { unsafeContext: "signal-stack" },
      { unsafeContext: "low-stack", callerFilter: { matches: ".*" } },
      { unsafeContext: "linker-busy" },
      { unsafeContext: "before-ready" },
      { unsafeContext: "before-ready", callerFilter: { matches: ".*" } },
    ]);
    const [signalStack, lowStackFiltered, linkerBusy, beforeReady, beforeReadyFiltered] = built;
    expect(signalStack).toEqual({ java: [], native: [], skipped: "signal-stack" });
    expect(lowStackFiltered).toBeInstanceOf(FilterMismatchError);
    expect(native.length).toBeGreaterThan(0);
    expect(fuzzy.length).toBeGreaterThan(0);
    // the Java walk is initialized by prepare(), so nothing is skipped
    expect(linkerBusy).toEqual({ java: [], native: fuzzy });
    expect(beforeReady).toEqual({ java: [], native, skipped: "before-ready" });
    expect(beforeReadyFiltered).toBeInstanceOf(FilterMismatchError);
  });
});

describe("AndroidStackTrace.build() of a Java hook in an unsafe context", () => {
  // like a Java hook: on the main thread, without a CPU context
  const buildOnMainThread = (unsafeContext: UnsafeContext, callerFilter: CallerFilter | null = null) =>
    onMainThread(() =>
      AndroidStackTrace.build({ ...settings, javaStackTrace: true, maxStackFrames: 2, callerFilter }, { unsafeContext, isJavaHook: true }),
    );

  it("captures the Java frames and checks the callerFilter before the app is ready", async () => {
    const beforeReady = await buildOnMainThread("before-ready");
    expect(beforeReady.java).toHaveLength(2);
    expect(beforeReady.skipped).toBeUndefined();
    expect((await buildOnMainThread("before-ready", { equals: "android.os.Looper.loop" })).java).toHaveLength(2);
  });

  it("captures the Java frames while another thread is in the linker, once the Java walk is initialized", async () => {
    AndroidStackTrace.prepare?.();
    const linkerBusy = await buildOnMainThread("linker-busy");
    expect(linkerBusy.java).toHaveLength(2);
    expect(linkerBusy.skipped).toBeUndefined();
  });
});

describe("AndroidStackTrace.build() with a callerFilter", () => {
  it("matches a nested class written with '$' or '.' in a hook file", async () => {
    const buildWith = (callerFilter: CallerFilter) => {
      const { hookSettings } = normalizeJavaHook("a.Foo", "bar", {
        hookSettings: { ...settings, callerFilter },
        decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
      });
      return onMainThread(() => AndroidStackTrace.build(hookSettings, { isJavaHook: true }));
    };
    const unfiltered = { java: [], native: [] };

    expect(await buildWith({ contains: "os.RuntimeInit$MethodAndArgsCaller" })).toEqual(unfiltered);
    expect(await buildWith({ startsWith: "com.android.internal.os.RuntimeInit.MethodAndArgsCaller" })).toEqual(unfiltered);
    expect(
      await thrownBy(() => AndroidStackTrace.build({ ...settings, callerFilter: { contains: "RuntimeInit$Other" } }, { isJavaHook: true })),
    ).toBeInstanceOf(FilterMismatchError);
  });

  // on the main thread, which runs android.os.Looper.loop further down the stack
  const build = (callerFilter: CallerFilter, isJavaHook = true) =>
    onMainThread(() => AndroidStackTrace.build({ ...settings, callerFilter }, { isJavaHook }));
  const dropped = async (callerFilter: CallerFilter) =>
    (await thrownBy(() => AndroidStackTrace.build({ ...settings, callerFilter }, { isJavaHook: true }))) instanceof FilterMismatchError;

  it("records a call with a matching method anywhere on the Java stack, without capturing frames", async () => {
    expect(await build({ equals: "android.os.Looper.loop" })).toEqual({ java: [], native: [] });
  });

  it("drops a call without a matching method", async () => {
    expect(await dropped({ contains: "matches.nothing" })).toBe(true);
  });

  it("doesn't match the innermost frame, the hooked method of a Java hook", async () => {
    const frames = await onMainThread(() => AndroidStackTrace.build({ ...settings, javaStackTrace: true, maxStackFrames: 1 }, { isJavaHook: false }));
    const innermost = frames.java[0].replace(/ \(.*$/, "");
    expect(await dropped({ equals: innermost })).toBe(true);
  });

  it("drops a call with a matching method anywhere on the Java stack with 'not', and records it without one", async () => {
    expect(await dropped({ not: { equals: "android.os.Looper.loop" } })).toBe(true);
    expect(await build({ not: { contains: "matches.nothing" } })).toEqual({ java: [], native: [] });
  });

  it("records the same Java frames as without a callerFilter, read after the call has returned", async () => {
    const tracing = { ...settings, javaStackTrace: true, maxStackFrames: 50 };
    const before = currentStackNumber();
    const [filtered, unfiltered] = await onMainThread(() =>
      [{ equals: "android.os.Looper.loop" }, null].map((callerFilter) => AndroidStackTrace.build({ ...tracing, callerFilter }, { isJavaHook: true })),
    );
    expect(currentStackNumber()).toBe(before + 2);
    expect(areStacksRead(before + 1)).toBe(false);

    expect(filtered.java.length).toBeGreaterThan(3);
    expect(filtered.java).toEqual(unfiltered.java);
  });

  it("leaves out the innermost frame, the hooked method of a Java hook", async () => {
    const traceOf = (isJavaHook: boolean, maxStackFrames: number) =>
      AndroidStackTrace.build({ ...settings, javaStackTrace: true, maxStackFrames }, { isJavaHook });
    const [ofJavaHook, ofNativeHook] = await onMainThread(() => [traceOf(true, 2), traceOf(false, 3)]);
    expect(ofJavaHook.java).toHaveLength(2);
    expect(ofJavaHook.java).toEqual(ofNativeHook.java.slice(1));
  });

  it("isn't checked for the hook of a native function", async () => {
    expect(await build({ contains: "matches.nothing" }, false)).toEqual({ java: [], native: [] });
  });
});

describe("AndroidStackTrace.build() with Java frames", () => {
  const buildOnMainThread = () =>
    onMainThread(() => AndroidStackTrace.build({ ...settings, javaStackTrace: true, maxStackFrames: 2 }, { isJavaHook: false }));

  it("captures formatted Java frames", async () => {
    const built = await buildOnMainThread();
    expect(built.java).toHaveLength(2);
    expect(built.java[0]).toMatch(/^.+\..+ \(.*:-?\d+\)$/);
  });

  it("reads the frames after the call has returned, and then releases the stack", async () => {
    const built = await buildOnMainThread();
    const stackNumber = currentStackNumber();
    expect(areStacksRead(stackNumber)).toBe(false);

    expect(built.java[0]).toMatch(/^.+\..+ \(.*:-?\d+\)$/);

    expect(areStacksRead(stackNumber)).toBe(true);
    expect(built.java).toBe(built.java);
  });

  it("has no Java frames in a native hook while an exception of the app is pending, which stays so", async () => {
    const { built, isStillPending } = await onMainThread(() => {
      const env = Java.vm.getEnv();
      env.throw(Java.use("java.lang.IllegalStateException").$new("of the app").$h);
      try {
        const request = { ...settings, javaStackTrace: true };
        return { built: AndroidStackTrace.build(request, { isJavaHook: false }), isStillPending: isExceptionPending() };
      } finally {
        env.exceptionClear();
      }
    });

    expect({ built, isStillPending }).toEqual({ built: { java: [], native: [], skipped: "pending-exception" }, isStillPending: true });
  });

  it("releases the stack of an event that is dropped", async () => {
    await onMainThread(() => {
      AndroidStackTrace.build({ ...settings, javaStackTrace: true, maxStackFrames: 2 }, { isJavaHook: false });
    });
    (globalThis as unknown as { gc: () => void }).gc();
    await waitUntil(() => areStacksRead(currentStackNumber()));
  });

  it("runs no hooks on the methods that read the frames", async () => {
    const built = await buildOnMainThread();
    const getStackTraceString = Java.use("android.util.Log").getStackTraceString.overload("java.lang.Throwable");
    const jsThreadId = Process.getCurrentThreadId();
    const runsHooks: boolean[] = [];
    getStackTraceString.implementation = function (throwable: Java.Wrapper) {
      if (Process.getCurrentThreadId() === jsThreadId) {
        const tid = enterHookCode();
        runsHooks.push(tid !== undefined);
        if (tid !== undefined) leaveHookCode(tid);
      }
      return getStackTraceString.call(this, throwable);
    };
    try {
      expect(built.java).toHaveLength(2);
    } finally {
      getStackTraceString.implementation = null;
    }
    expect(runsHooks).toEqual([false]);
  });

  it("captures the frames that Throwable.getStackTrace() has", async () => {
    const limit = 100;
    const [frames, elements] = await onMainThread(() => {
      const built = AndroidStackTrace.build({ ...settings, javaStackTrace: true, maxStackFrames: limit }, { isJavaHook: false });
      return [built.java, Java.use("java.lang.Throwable").$new().getStackTrace().map(formatStackTraceElement)];
    });
    expect(frames).toEqual(elements);
    expect(frames.some((frame) => frame.startsWith("java.lang.reflect.Method.invoke (") && frame.endsWith(":-2)"))).toBe(true);
  });

  describe("of methods that are hooked themselves", () => {
    const collectionsSort = () => Java.use("java.util.Collections").sort.overload("java.util.List");
    const namesOf = (frames: string[]) => frames.map((frame) => frame.slice(0, frame.indexOf(" (")).replace(/Element\d+/, "Element"));
    const CALLERS = [
      "java.util.ComparableTimSort.countRunAndMakeAscending",
      "java.util.ComparableTimSort.sort",
      // Two overloads, of which one calls the other.
      "java.util.Arrays.sort",
      "java.util.Arrays.sort",
      "java.util.ArrayList.sort",
      "java.util.Collections.sort",
    ];

    // Collections.sort() calls ArrayList.sort() and Arrays.sort(), which calls compareTo() of the elements.
    async function framesOfCompareTo(
      replace: () => (() => void)[],
      request: { isJavaHook: boolean; callerFilter?: CallerFilter },
    ): Promise<string[]> {
      const Element = Java.registerClass({
        name: `frooky.test.Element${Date.now()}`,
        implements: [Java.use("java.lang.Comparable")],
        methods: {
          compareTo(): number {
            built ??= AndroidStackTrace.build(
              { ...settings, javaStackTrace: true, maxStackFrames: request.isJavaHook ? 6 : 7, callerFilter: request.callerFilter ?? null },
              { isJavaHook: request.isJavaHook },
            );
            return 0;
          },
        },
      });
      let built: ReturnType<typeof AndroidStackTrace.build> | undefined;
      const restore = replace();
      try {
        await untilHooked(
          () => {
            const list = Java.use("java.util.ArrayList").$new();
            for (let i = 0; i < 2; i++) list.add(Element.$new());
            collectionsSort().call(Java.use("java.util.Collections"), list);
          },
          () => built !== undefined,
        );
      } finally {
        restore.forEach((run) => run());
      }
      return namesOf(built!.java);
    }

    // As frooky does it for a hook.
    const replaceMethod = (method: Java.Method) => {
      installJavaHook(method, function (this: Java.Wrapper, ...args: Java.Wrapper[]) {
        return method.apply(this, args);
      } as Java.MethodImplementation);
      return () => revertJavaHook(method);
    };
    const hookAll = () => [
      replaceMethod(collectionsSort()),
      replaceMethod(Java.use("java.util.ArrayList").sort.overload("java.util.Comparator")),
      replaceMethod(Java.use("java.util.Arrays").sort.overload("[Ljava.lang.Object;", "int", "int", "java.util.Comparator")),
      replaceMethod(Java.use("java.util.Arrays").sort.overload("[Ljava.lang.Object;", "int", "int")),
    ];

    for (const isJavaHook of [true, false]) {
      it(`leaves out what the hooks add, and reads as many frames as without them, isJavaHook ${isJavaHook}`, async () => {
        const expected = isJavaHook ? CALLERS : ["frooky.test.Element.compareTo", ...CALLERS];

        expect(await framesOfCompareTo(() => [], { isJavaHook })).toEqual(expected);
        expect(await framesOfCompareTo(hookAll, { isJavaHook })).toEqual(expected);
      });
    }

    it("leaves it out with a callerFilter too, which reads the stack first", async () => {
      const callerFilter = { startsWith: "java.util.Collections" };
      expect(await framesOfCompareTo(hookAll, { isJavaHook: true, callerFilter })).toEqual(CALLERS);
    });
  });

  it("keeps the frame of a method whose replacement doesn't call the original", async () => {
    const sort = Java.use("java.util.Collections").sort.overload("java.util.List");
    let frames: string[] | undefined;
    installJavaHook(sort, () => {
      frames = AndroidStackTrace.build({ ...settings, javaStackTrace: true, maxStackFrames: 3 }, { isJavaHook: false }).java;
    });
    try {
      await untilHooked(
        () => sort.call(Java.use("java.util.Collections"), Java.use("java.util.ArrayList").$new()),
        () => frames !== undefined,
      );
    } finally {
      revertJavaHook(sort);
    }
    expect(frames![0]).toMatch(/^java\.util\.Collections\.sort \(/);
  });

  it("reads frames with any name, file and line like their StackTraceElement", async () => {
    const declarations: [className: string, method: string, file: string | null, line: number][] = [
      ["com.example.Outer$Inner", "<init>", "Outer.kt", 12],
      ["a.b", "c", null, 5],
      ["a.b", "native", "B.java", -2],
      ["a.b", "nativeWithoutFile", null, -2],
      ["a.b", "withoutLine", "B.java", -1],
      ["a.b", "withoutAnything", null, -1],
      ["a.b", "c", "", 1],
      ["a.b", "c", "r8 (1):2", 3],
      ["com.example.Ünicode", "größe", "Größe.kt", 1],
    ];
    const [frames, names, expected] = await onMainThread(() => {
      const element = Java.use("java.lang.StackTraceElement");
      const elements = declarations.map((declaration) => element.$new(...declaration));
      const throwable = Java.use("java.lang.Throwable").$new();
      throwable.setStackTrace(Java.array("java.lang.StackTraceElement", elements));
      const stack = readJavaStack(throwable.$h);
      return [
        formatJavaFrames(stack, { first: 0, count: 100 }),
        stack.frames.map((frame) => frame.slice(0, frame.indexOf("("))),
        elements.map(formatStackTraceElement),
      ];
    });
    expect(frames).toEqual(expected);
    expect(names).toEqual(declarations.map(([className, method]) => `${className}.${method}`));
  });

  describe("of a native hook", () => {
    // The first Java frame of each call of a function, or why there is none. With `text`, only of the calls that pass it.
    async function firstFramesOf(module: string, symbol: string, call: () => void, { text, count = 1 }: { text?: string; count?: number } = {}) {
      await onMainThread(() => AndroidStackTrace.prepare?.());
      const events: NativeHookEvent[] = [];
      const errorSpy = spyOn(logger, "error");
      const addEventToLog = (event: NativeHookEvent) => (!text || event.argsIn?.[0].value === text) && events.push(event);
      const manager = new NativeHookManager(AndroidStackTrace, { isTargetReady: true, addEventToLog } as unknown as AgentContext);
      const hookSettings = { ...settings, javaStackTrace: true, maxStackFrames: 1 };
      const params = text ? normalizeInputParams(["const char *"]) : undefined;
      const [hooks] = await manager.resolveHooks([{ module, symbol, params, hookSettings, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS }]);
      manager.registerHooks(hooks as NativeHook[]);
      try {
        await untilHooked(call, () => events.length >= count);
        expect(errorSpy.mock.calls).toEqual([]);
      } finally {
        errorSpy.mockRestore();
        manager.unregisterHooks(hooks as NativeHook[]);
      }
      return events.map(({ stackTrace }) => stackTrace!.skipped ?? stackTrace!.java[0] ?? "no frames");
    }

    it("starts with the Java method that called into C", async () => {
      const name = "FROOKY_STACK_TRACE";
      const [frame] = await firstFramesOf("libc.so", "getenv", () => Java.use("android.system.Os").getenv(name), { text: name });
      expect(frame).toBe("libcore.io.Linux.getenv (Linux.java:-2)");
    });

    it("starts with the @FastNative method that called into C", async () => {
      const name = "frooky.stack.trace";
      const getProperty = () => Java.use("android.os.SystemProperties").get(name);
      const [frame] = await firstFramesOf("libc.so", "__system_property_find", getProperty, { text: name });
      expect(frame).toMatch(/^android\.os\.SystemProperties\.native_\w+ /);
    });

    it("has no frames if a @CriticalNative method called into C, where a walk would crash the app", async () => {
      const [ofSin] = await firstFramesOf("libm.so", "sin", () => Java.use("java.lang.Math").sin(0.5));
      expect(ofSin).toBe("critical-native");

      const [ofGetppid] = await firstFramesOf("libc.so", "getppid", () => Java.use("android.system.Os").getppid());
      expect(ofGetppid).toBe(Number(Java.androidVersion) >= 16 ? "critical-native" : "libcore.io.Linux.getppid (Linux.java:-2)");
    });

    it("has no frames on a thread that ART is still setting up", async () => {
      const startThread = () => {
        const thread = Java.use("android.os.HandlerThread").$new("frooky-test");
        thread.start();
        thread.quit();
      };
      expect(await firstFramesOf("libc.so", "gettid", startThread, { count: 50 })).toContain("no frames");
    });
  });

  it("caps Java and native stack traces separately in a native hook on a Java thread", async () => {
    await onMainThread(() => AndroidStackTrace.prepare?.());
    // On Android 15 x86_64, system libraries omit .eh_frame/frame pointers so Backtracer.ACCURATE stops after 1 frame
    // (the caller at [rsp]); limit=1 still verifies independent budgets (1 Java + 1 native = 2 frames total).
    const limit = 1;
    const markerPriority = 13;
    let built: HookResult["built"][number];
    const setpriority = Process.getModuleByName("libc.so").getExportByName("setpriority");
    const listener = Interceptor.attach(setpriority, {
      onEnter(args) {
        if (built !== undefined || args[2].toInt32() !== markerPriority) return;
        built = AndroidStackTrace.build(
          { ...settings, maxStackFrames: limit, nativeStackTrace: true, javaStackTrace: true },
          { ctx: this.context, isJavaHook: false },
        );
      },
    });
    try {
      await untilHooked(
        () => {
          void onMainThread(() => {
            const ht = Java.use("android.os.HandlerThread").$new("frooky-stack-cap", markerPriority);
            ht.start();
            ht.quit();
            ht.join();
          });
        },
        () => built !== undefined,
      );
    } finally {
      listener.detach();
    }
    const trace = built as { java: string[]; native: string[] };
    expect(trace.java).toHaveLength(limit);
    expect(trace.native).toHaveLength(limit);
  });
});
