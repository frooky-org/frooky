import Java from "frida-java-bridge";
import type { CallerFilter } from "../../../shared/frookySettings";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../../shared/defaultValues";
import type { AgentContext } from "../../../shared/hook/agentContext";
import type { Hook } from "../../../shared/hook/hook";
import { filteredCallCount } from "../../../shared/hook/hook";
import { sleepMilliseconds } from "../../../shared/utils";
import { compileCallerFilter } from "../../../shared/hook/callerFilter";
import { AndroidStackTrace } from "../../androidStackTrace";
import { forgetMethods, hasMatchingCaller } from "../javaCallerFilter";
import type { JavaHook } from "./javaHook";
import { JavaHookManager } from "./javaHookManager";

const FROM_LIST: CallerFilter = { startsWith: "java.util.ArrayList." };
const FROM_ELSEWHERE: CallerFilter = { startsWith: "com.example." };

type RunWithHooks = (counts: () => { recorded: number[]; dropped: number[] }, manager: JavaHookManager, hooks: JavaHook[]) => void;
type RecordedCalls = { callerFilter?: CallerFilter; inheritedBy?: readonly Java.Wrapper[] };

const withHooks = (method: Java.Method, filters: CallerFilter[], run: RunWithHooks): Promise<void> =>
  withHooksOn(
    method,
    filters.map((callerFilter) => ({ callerFilter })),
    run,
  );

function hookOf(method: Java.Method, { callerFilter, inheritedBy }: RecordedCalls): JavaHook {
  return {
    hookedClass: String((inheritedBy?.[0] ?? method.holder).$className),
    method,
    methodName: method.methodName,
    methodType: method.type === Java.MethodType.Static ? "static" : "instance",
    inheritedBy,
    params: [],
    hookSettings: { ...DEFAULT_HOOK_SETTINGS, ...(callerFilter && { callerFilter }) },
    decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
  } as unknown as JavaHook;
}

// Hooks `method` with each of the hooks, and passes `run` how many calls each one recorded and dropped so far.
async function withHooksOn(method: Java.Method, recordedCalls: RecordedCalls[], run: RunWithHooks): Promise<void> {
  const recorded = new Map<Hook, number>();
  const agent = { addEventToLog: (_event: unknown, hook: Hook) => recorded.set(hook, (recorded.get(hook) ?? 0) + 1) } as unknown as AgentContext;
  const manager = new JavaHookManager(AndroidStackTrace, agent);
  const hooks = recordedCalls.map((calls) => hookOf(method, calls));
  try {
    expect(manager.registerHooks(hooks)).toBe(hooks.length);
    run(() => ({ recorded: hooks.map((hook) => recorded.get(hook) ?? 0), dropped: hooks.map(filteredCallCount) }), manager, hooks);
  } finally {
    // frooky releases what they used in the background, so the tests don't wait for it.
    manager.unregisterHooks(hooks);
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

describe("JavaNativeFilter", () => {
  // Unlike a Point, which Android compares while the app starts.
  const point = () => Java.use("android.graphics.PointF").$new(1, 2);
  const equalsOfPoint = () => Java.use("android.graphics.PointF").equals.overload("java.lang.Object") as Java.Method;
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

  // HashSet, LinkedHashSet and TreeSet inherit it from AbstractSet.
  const equalsOfSets = () => Java.use("java.util.AbstractSet").equals.overload("java.lang.Object") as Java.Method;
  const [hashSet, linkedHashSet, treeSet] = ["HashSet", "LinkedHashSet", "TreeSet"].map((name) => () => Java.use(`java.util.${name}`));

  it("needs no JavaScript for a call on an object of another class, also not for the first one", async () => {
    const [list, hashes, tree] = [listOf(50), hashSet().$new(), treeSet().$new()];
    await withHooksOn(equalsOfSets(), [{ inheritedBy: [treeSet()] }], (counts, _manager, [hook]) => {
      expect([list.indexOf(hashes), hashes.equals(hashes)]).toEqual([-1, true]);
      expect([hook.nativeFilteredCalls!(), counts()]).toEqual([51, { recorded: [0], dropped: [51] }]);
      expect([tree.equals(tree), tree.equals(hashes), hashes.equals(tree)]).toEqual([true, true, true]);
      expect([hook.nativeFilteredCalls!(), counts()]).toEqual([52, { recorded: [2], dropped: [52] }]);
    });
  });

  it("checks the object and the callers for each hook", async () => {
    const list = listOf(20);
    const searched = [hashSet(), linkedHashSet(), treeSet()].map((set) => set.$new());
    const hooks: RecordedCalls[] = [
      { inheritedBy: [treeSet()] },
      { inheritedBy: [hashSet()], callerFilter: FROM_LIST },
      { inheritedBy: [linkedHashSet()], callerFilter: { not: FROM_LIST } },
      { inheritedBy: [hashSet()], callerFilter: FROM_ELSEWHERE },
    ];
    await withHooksOn(equalsOfSets(), hooks, (counts) => {
      for (const set of searched) {
        list.indexOf(set);
        set.equals(set);
      }
      const recorded = [21, 40, 1, 0];
      expect(counts()).toEqual({ recorded, dropped: recorded.map((count) => 63 - count) });
    });
  });

  const threadCases = [
    ["callers", () => [equalsOfPoint(), { callerFilter: FROM_ELSEWHERE }, { callerFilter: FROM_LIST }, point] as const],
    ["objects", () => [equalsOfSets(), { inheritedBy: [treeSet()] }, { inheritedBy: [hashSet()] }, () => hashSet().$new()] as const],
  ] as const;
  for (const [what, setup] of threadCases) {
    it(`counts each call of several threads once by its ${what}, while garbage is collected and hooks come and go`, async () => {
      const [THREADS, SEARCHES, LENGTH] = [4, 40, 200];
      const [method, dropped, matching, newObject] = setup();
      const runtime = Java.use("java.lang.Runtime").getRuntime();
      const recorded = { count: 0 };
      const manager = new JavaHookManager(AndroidStackTrace, { addEventToLog: () => recorded.count++ } as unknown as AgentContext);
      const [dropping, recording] = [hookOf(method, dropped), hookOf(method, matching)];
      try {
        manager.registerHooks([dropping]);
        let running = THREADS;
        const threads = Array.from({ length: THREADS }, () =>
          onNewThread(() => {
            const [list, object] = [listOf(LENGTH), newObject()];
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
  }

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

  it("doesn't take the hooked method for a caller", async () => {
    const [list, object] = [listOf(20), point()];
    await withHooks(equalsOfPoint(), [{ not: { startsWith: "android.graphics.PointF." } }], (counts) => {
      list.indexOf(object);
      expect(counts()).toEqual({ recorded: [20], dropped: [0] });
    });
  });

  it("knows the methods of more stacks than its first table has room for", async () => {
    // No frames that exist: only their addresses and names are compared.
    const COUNT = 1000;
    const addresses = Memory.alloc(2 * COUNT * 8);
    for (let i = 0; i < COUNT; i++) addresses.add(i * 8).writeU64(0x10000 + i * 8);
    const throwable = Java.use("java.lang.Throwable").$new();
    Java.vm.perform(() => {
      const env = Java.vm.getEnv();
      const methodsAndPcs = env.newLongArray(2 * COUNT);
      env.setLongArrayRegion(methodsAndPcs, 0, 2 * COUNT, addresses);
      const backtrace = env.newObjectArray(1, env.findClass("java/lang/Object"), methodsAndPcs);
      throwable.backtrace.value = Java.cast(backtrace, Java.use("java.lang.Object"));
    });
    const names = Array.from({ length: COUNT }, (_, i) => `com.example.Many.method${i}(Many.java:1)`);

    const [list, object] = [listOf(20), point()];
    await withHooks(equalsOfPoint(), [FROM_LIST], (counts) => {
      expect(hasMatchingCaller(throwable.$h, compileCallerFilter(FROM_LIST), () => names)).toBe(false);
      for (let i = 0; i < 5; i++) object.equals(object);
      list.indexOf(object);
      expect(counts()).toEqual({ recorded: [20], dropped: [5] });
    });
    forgetMethods();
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

  it("passes more integers than an ARM processor has registers for", async () => {
    const SimpleTimeZone = Java.use("java.util.SimpleTimeZone");
    const init = SimpleTimeZone.$init.overload("int", "java.lang.String", ...Array<string>(8).fill("int"));
    const newZone = () => String(SimpleTimeZone.$new(3600000, "Test", 2, 2, 3, 7200000, 9, -1, 4, 10800000).toString());
    const expected = newZone();
    await withHooks(init, [FROM_ELSEWHERE], (counts) => {
      expect([newZone(), newZone(), newZone()]).toEqual([expected, expected, expected]);
      expect(counts().dropped).toEqual([3]);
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
