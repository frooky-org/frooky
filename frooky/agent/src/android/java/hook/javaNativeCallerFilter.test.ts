import Java from "frida-java-bridge";
import type { CallerFilter } from "../../../shared/frookySettings";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../../shared/defaultValues";
import type { AgentContext } from "../../../shared/hook/agentContext";
import type { Hook } from "../../../shared/hook/hook";
import { filteredCallCount } from "../../../shared/hook/hook";
import { sleepMilliseconds } from "../../../shared/utils";
import { AndroidStackTrace } from "../../androidStackTrace";
import type { JavaHook } from "./javaHook";
import { JavaHookManager } from "./javaHookManager";

const FROM_LIST: CallerFilter = { startsWith: "java.util.ArrayList." };
const FROM_ELSEWHERE: CallerFilter = { startsWith: "com.example." };

// Hooks `method` with one hook per filter, and passes `run` how many calls each one recorded and dropped so far.
async function withHooks(
  method: Java.Method,
  filters: CallerFilter[],
  run: (counts: () => { recorded: number[]; dropped: number[] }, manager: JavaHookManager, hooks: JavaHook[]) => void,
): Promise<void> {
  const recorded = new Map<Hook, number>();
  const agent = { addEventToLog: (_event: unknown, hook: Hook) => recorded.set(hook, (recorded.get(hook) ?? 0) + 1) } as unknown as AgentContext;
  const manager = new JavaHookManager(AndroidStackTrace, agent);
  const hooks = filters.map(
    (callerFilter): JavaHook =>
      ({
        method,
        methodName: method.methodName,
        methodType: method.type === Java.MethodType.Static ? "static" : "instance",
        params: [],
        hookSettings: { ...DEFAULT_HOOK_SETTINGS, callerFilter },
        decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
      }) as unknown as JavaHook,
  );
  try {
    expect(manager.registerHooks(hooks)).toBe(hooks.length);
    run(() => ({ recorded: hooks.map((hook) => recorded.get(hook) ?? 0), dropped: hooks.map(filteredCallCount) }), manager, hooks);
  } finally {
    await manager.prepareDetach();
  }
}

const pthreadCreate = new NativeFunction(Module.getGlobalExportByName("pthread_create"), "int", ["pointer", "pointer", "pointer", "pointer"]);
const pthreadDetach = new NativeFunction(Module.getGlobalExportByName("pthread_detach"), "int", ["pointer"]);
const threadMains: NativeCallback<any, any>[] = [];

function onNewThread(run: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const main = new NativeCallback(
      () => {
        try {
          Java.vm.perform(run);
          setTimeout(resolve, 0);
        } catch (e) {
          setTimeout(() => reject(e as Error), 0);
        }
        return NULL;
      },
      "pointer",
      ["pointer"],
    );
    threadMains.push(main);
    const thread = Memory.alloc(Process.pointerSize);
    if (pthreadCreate(thread, NULL, main, NULL) !== 0) reject(new Error("pthread_create failed"));
    else pthreadDetach(thread.readPointer());
  });
}

describe("JavaNativeCallerFilter", () => {
  const point = () => Java.use("android.graphics.Point").$new(1, 2);
  const equalsOfPoint = () => Java.use("android.graphics.Point").equals.overload("java.lang.Object") as Java.Method;
  // ArrayList.indexOf() calls equals() for each element.
  const listOf = (count: number) => Java.use("java.util.ArrayList").$new(Java.use("java.util.Collections").nCopies(count, "x"));

  it("drops the calls of other callers, and returns what the method returns", async () => {
    const [list, object] = [listOf(50), point()];
    await withHooks(equalsOfPoint(), [FROM_ELSEWHERE], (counts) => {
      expect([list.indexOf(object), object.equals(point()), object.equals(object)]).toEqual([-1, true, true]);
      expect(counts()).toEqual({ recorded: [0], dropped: [52] });
    });
  });

  it("only needs JavaScript for the first call from each place", async () => {
    const [list, object] = [listOf(50), point()];
    await withHooks(equalsOfPoint(), [FROM_ELSEWHERE], (_counts, _manager, [hook]) => {
      list.indexOf(object);
      const inC = hook.nativeFilteredCalls!();
      expect(inC).toBeGreaterThanOrEqual(49);
      list.indexOf(object);
      expect(hook.nativeFilteredCalls!()).toBe(inC + 50);
    });
  });

  it("counts each call of several threads once, while garbage is collected and hooks come and go", async () => {
    const [THREADS, SEARCHES, LENGTH] = [4, 40, 200];
    const runtime = Java.use("java.lang.Runtime").getRuntime();
    const recorded = { count: 0 };
    const manager = new JavaHookManager(AndroidStackTrace, { addEventToLog: () => recorded.count++ } as unknown as AgentContext);
    const hookOf = (callerFilter: CallerFilter) =>
      ({
        method: equalsOfPoint(),
        methodName: "equals",
        methodType: "instance",
        params: [],
        hookSettings: { ...DEFAULT_HOOK_SETTINGS, callerFilter },
        decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
      }) as unknown as JavaHook;
    const [dropping, recording] = [hookOf(FROM_ELSEWHERE), hookOf(FROM_LIST)];
    try {
      manager.registerHooks([dropping]);
      let running = THREADS;
      const threads = Array.from({ length: THREADS }, () =>
        onNewThread(() => {
          const [list, object] = [listOf(LENGTH), point()];
          for (let i = 0; i < SEARCHES; i++) list.indexOf(object);
        }).finally(() => running--),
      );
      for (let i = 0; running > 0; i++) {
        if (i % 2 === 0) manager.registerHooks([recording]);
        else manager.unregisterHooks([recording]);
        runtime.gc();
        await sleepMilliseconds(5);
      }
      await Promise.all(threads);
      expect(filteredCallCount(dropping)).toBe(THREADS * SEARCHES * LENGTH);
    } finally {
      await manager.prepareDetach();
    }
  });

  it("records the calls of a matching caller, also after dropped ones", async () => {
    const [list, object] = [listOf(20), point()];
    await withHooks(equalsOfPoint(), [FROM_LIST], (counts) => {
      for (let i = 0; i < 5; i++) object.equals(object);
      expect(counts()).toEqual({ recorded: [0], dropped: [5] });
      list.indexOf(object);
      expect(counts()).toEqual({ recorded: [20], dropped: [5] });
    });
  });

  it("checks `not` and the filters of several hooks on one method", async () => {
    const [list, object] = [listOf(20), point()];
    await withHooks(equalsOfPoint(), [FROM_LIST, { not: FROM_LIST }, FROM_ELSEWHERE], (counts) => {
      list.indexOf(object);
      for (let i = 0; i < 5; i++) object.equals(object);
      expect(counts()).toEqual({ recorded: [20, 5, 0], dropped: [5, 20, 25] });
    });
  });

  it("lets a hook without a filter record every call, and drops them again without it", async () => {
    const object = point();
    await withHooks(equalsOfPoint(), [FROM_ELSEWHERE], (counts, manager, [filtered]) => {
      const all = { ...filtered, hookSettings: DEFAULT_HOOK_SETTINGS };
      for (let i = 0; i < 3; i++) object.equals(object);
      manager.registerHooks([all]);
      for (let i = 0; i < 3; i++) object.equals(object);
      manager.unregisterHooks([all]);
      for (let i = 0; i < 3; i++) object.equals(object);
      expect(counts()).toEqual({ recorded: [0], dropped: [9] });
    });
  });

  it("passes arguments of every type on, in registers and on the stack", async () => {
    const Math = Java.use("java.lang.Math");
    const cases: [Java.Method, () => unknown, unknown][] = [
      [Math.max.overload("double", "double"), () => Math.max.overload("double", "double").call(Math, 1.5, 2.5), 2.5],
      [Math.min.overload("float", "float"), () => Math.min.overload("float", "float").call(Math, 1.5, 2.5), 1.5],
      [
        Math.max.overload("long", "long"),
        () => String(Math.max.overload("long", "long").call(Math, int64("-5000000000"), int64("-6000000000"))),
        "-5000000000",
      ],
      [Math.abs.overload("int"), () => Math.abs.overload("int").call(Math, -7), 7],
    ];
    for (const [method, call, expected] of cases) {
      await withHooks(method, [FROM_ELSEWHERE], (counts) => {
        expect([call(), call(), call()]).toEqual([expected, expected, expected]);
        expect(counts()).toEqual({ recorded: [0], dropped: [3] });
      });
    }
  });

  it("passes more arguments than there are registers", async () => {
    const Gradient = Java.use("android.graphics.LinearGradient");
    const init = Gradient.$init.overload("float", "float", "float", "float", "int", "int", "android.graphics.Shader$TileMode");
    const mode = Java.use("android.graphics.Shader$TileMode").CLAMP.value;
    const regionMatches = Java.use("java.lang.String").regionMatches.overload("boolean", "int", "java.lang.String", "int", "int");
    const text = Java.use("java.lang.String").$new("Hello World");
    await withHooks(init, [FROM_ELSEWHERE], (counts) => {
      for (let i = 0; i < 3; i++) expect(Gradient.$new(1, 2, 3, 4, 5, 6, mode)).not.toBeNull();
      expect(counts().dropped).toEqual([3]);
    });
    await withHooks(regionMatches, [FROM_ELSEWHERE], (counts) => {
      const matches = () => [text.regionMatches(true, 6, "a WORLD", 2, 5), text.regionMatches(false, 6, "a WORLD", 2, 5)];
      expect([matches(), matches()]).toEqual([
        [true, false],
        [true, false],
      ]);
      expect(counts().dropped).toEqual([4]);
    });
  });

  it("lets the app get the exception of the method", async () => {
    const Integer = Java.use("java.lang.Integer");
    const parse = Integer.parseInt.overload("java.lang.String");
    await withHooks(parse, [FROM_ELSEWHERE], (counts) => {
      for (let i = 0; i < 3; i++) {
        expect(Integer.parseInt("12")).toBe(12);
        expect(() => Integer.parseInt("x")).toThrow("NumberFormatException");
      }
      expect(counts()).toEqual({ recorded: [0], dropped: [6] });
    });
  });

  it("doesn't call itself for a hook of the constructor of Throwable", async () => {
    const Throwable = Java.use("java.lang.Throwable");
    await withHooks(Throwable.$init.overload(), [FROM_ELSEWHERE], () => {
      for (let i = 0; i < 5; i++) expect(Throwable.$new().getMessage()).toBeNull();
    });
  });
});
