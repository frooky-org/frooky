import ObjC from "frida-objc-bridge";
import { NativeCallerFilter } from "../../../shared/gum/nativeCallerFilter";
import { nativeStackFrames } from "../../../shared/gum/nativeStackTrace";
import { stackBounds } from "../../../shared/gum/unsafeContext";
import type { CallerFilter } from "../../../shared/frookySettings";
import type { HookStackTrace, UnsafeContext } from "../../../shared/platformStackTrace";
import type { ObjcHook } from "./objcHook";
import type { SwizzledObjcHook } from "./objcSwizzle";
import { callbackArgTypes, ObjcSwizzler, swizzleCallTypes } from "./objcSwizzle";
import { sleepMilliseconds } from "../../../shared/utils";

// The first DebugSymbol.fromAddress() call on iOS Simulator indexes the dyld shared cache via CoreSymbolication.
const FIRST_SYMBOL_TIMEOUT_MS = 120_000;

const LIBC = Process.getModuleByAddress(Module.getGlobalExportByName("atoi")).name;
const CLASS_NAME = "FrookyObjcSwizzleTest";
const IDLE_MS = 50;
const itWithInterceptor = Process.codeSigningPolicy === "required" ? it.skip : it;

// A class of this test only, registered once per process, whose method the tests swizzle directly
const TestClass: ObjC.Object =
  ObjC.classes[CLASS_NAME] ??
  ObjC.registerClass({
    name: CLASS_NAME,
    methods: { "- add:to:": { retType: "int", argTypes: ["int", "int"], implementation: (a: number, b: number) => a + b } },
  });

const method = (): NativePointer => TestClass["- add:to:"].handle;
const implementation = (): NativePointer => ObjC.api.method_getImplementation(method());

// A hook that runs `onEnter` on every call of the swizzled method and records no event
function swizzledHook(onEnter: () => void): SwizzledObjcHook {
  return {
    hook: {} as ObjcHook,
    needsStackTrace: false,
    maxStackFrames: 0,
    enterSwizzled: () => {
      onEnter();
      return undefined;
    },
    leaveSwizzled: () => {},
    unwindHandler: { ended: () => {} },
  };
}

// A hook that records the stack trace of each call
function tracingHook(stackTraces: HookStackTrace[], maxStackFrames = 8): SwizzledObjcHook {
  return {
    hook: {} as ObjcHook,
    needsStackTrace: true,
    maxStackFrames,
    enterSwizzled: (_self, _args, buildStackTrace) => {
      stackTraces.push(buildStackTrace());
      return undefined;
    },
    leaveSwizzled: () => {},
    unwindHandler: { ended: () => {} },
  };
}

const TWO_INTS = swizzleCallTypes({ encodedArgTypes: ["int", "int"], encodedReturnType: "int" })!;

describe("callbackArgTypes()", () => {
  it("keeps whole registers, and the size of the arguments on the stack, so the original method gets the same values", () => {
    const types = callbackArgTypes(["int", "BOOL", "id", "double", "int", "int", "int", "BOOL", "short", "int", "float", "NSInteger"]);
    expect(types.join()).toBe("pointer,pointer,pointer,double,pointer,pointer,pointer,uint8,uint16,uint32,float,pointer");
  });
});

describe("ObjcSwizzler", () => {
  let instance: ObjC.Object;
  let original: NativePointer;

  beforeAll(() => {
    instance = TestClass.alloc().init();
    original = implementation();
  });

  afterAll(() => {
    ObjC.api.method_setImplementation(method(), original);
    instance.release();
  });

  it("swizzles and restores a method of a known class also for a subclass that has called it", async () => {
    const swizzler = new ObjcSwizzler(IDLE_MS);
    const subclass = ObjC.classes[`${CLASS_NAME}Child`] ?? ObjC.registerClass({ name: `${CLASS_NAME}Child`, super: TestClass });
    const child = subclass.alloc().init();
    let calls = 0;
    expect(child.add_to_(2, 3)).toBe(5);

    const hook = swizzledHook(() => calls++);
    swizzler.add(method(), original, TWO_INTS, { ...hook, hook: { classHandle: TestClass.handle } as ObjcHook });
    expect(child.add_to_(2, 3)).toBe(5);
    expect(await swizzler.restoreAll(5000)).toBe(true);
    expect(child.add_to_(2, 3)).toBe(5);

    expect(implementation()).toEqual(original);
    expect(calls).toBe(1);
    child.release();
  });

  describe("restoreAll()", () => {
    it("points every swizzled method at its original implementation again", async () => {
      const swizzler = new ObjcSwizzler(IDLE_MS);
      let calls = 0;
      swizzler.add(
        method(),
        original,
        TWO_INTS,
        swizzledHook(() => calls++),
      );
      expect(implementation()).not.toEqual(original);
      expect(instance.add_to_(2, 3)).toBe(5);

      expect(await swizzler.restoreAll(5000)).toBe(true);

      expect(implementation()).toEqual(original);
      expect(swizzler.retiredCount).toBe(0);
      expect(instance.add_to_(2, 3)).toBe(5);
      expect(calls).toBe(1);
    });

    it("keeps the callback of a call that is inside it until the call has returned through it", async () => {
      const swizzler = new ObjcSwizzler(IDLE_MS);
      let restoring: Promise<boolean> | undefined;
      let retiredDuringCall = 0;
      swizzler.add(
        method(),
        original,
        TWO_INTS,
        swizzledHook(() => {
          restoring ??= swizzler.restoreAll(5000);
          retiredDuringCall = swizzler.retiredCount;
        }),
      );

      expect(instance.add_to_(2, 3)).toBe(5);

      expect(implementation()).toEqual(original);
      expect(retiredDuringCall).toBe(1);
      expect(await restoring).toBe(true);
      expect(swizzler.retiredCount).toBe(0);
    });

    it("swizzles no method afterwards", async () => {
      const swizzler = new ObjcSwizzler(IDLE_MS);
      await swizzler.restoreAll(5000);

      expect(() =>
        swizzler.add(
          method(),
          original,
          TWO_INTS,
          swizzledHook(() => {}),
        ),
      ).toThrow("frooky is detaching");
      expect(implementation()).toEqual(original);
    });
  });

  describe("remove()", () => {
    it("restores the original implementation once the last hook is removed", async () => {
      const swizzler = new ObjcSwizzler(IDLE_MS);
      const first = swizzledHook(() => {});
      const second = swizzledHook(() => {});
      swizzler.add(method(), original, TWO_INTS, first);
      swizzler.add(method(), original, TWO_INTS, second);

      swizzler.remove(method(), first);
      expect(implementation()).not.toEqual(original);
      swizzler.remove(method(), second);

      expect(implementation()).toEqual(original);
      expect(await swizzler.restoreAll(5000)).toBe(true);
    });
  });

  describe("callerFilter", () => {
    // NSInvocation sends the message from CoreFoundation, with arguments and return values of any type.
    const invoke = (target: ObjC.Object, selector: string, args: NativePointer[]) => {
      const sel = ObjC.selector(selector);
      const invocation = ObjC.classes.NSInvocation.invocationWithMethodSignature_(target.methodSignatureForSelector_(sel));
      invocation.setSelector_(sel);
      args.forEach((arg, i) => invocation.setArgument_atIndex_(arg, i + 2));
      invocation.invokeWithTarget_(target);
    };
    const callers: CallerFilter[] = [{ equals: "CoreFoundation" }, { equals: LIBC }, { not: { equals: "CoreFoundation" } }];
    const methods: [selector: string, args: string[], returns: string][] = [
      ["frookyInt:", ["int"], "int"],
      ["frookyDoubles::", ["double", "double"], "double"],
      ["frookyVoid", [], "void"],
      ["frookyMany:::::::::", Array(9).fill("int64"), "pointer"],
    ];

    for (const [selector, argTypes, returnType] of methods) {
      it(`matches the module that sent the message, for a method with ${argTypes.length} arguments that returns ${returnType}`, async () => {
        const cls =
          ObjC.classes[`FrookyCaller${argTypes.length}`] ??
          ObjC.registerClass({
            name: `FrookyCaller${argTypes.length}`,
            methods: { [`- ${selector}`]: { retType: returnType, argTypes, implementation: () => (returnType === "pointer" ? NULL : 0) } },
          });
        const target = cls.alloc().init();
        const handle = cls[`- ${selector}`].handle;
        const toObjcType = (type: string) => ({ int64: "NSInteger", pointer: "id" })[type] ?? type;
        const callTypes = swizzleCallTypes({ encodedArgTypes: argTypes.map(toObjcType), encodedReturnType: toObjcType(returnType) })!;
        const filters = callers.map((caller) => new NativeCallerFilter(caller, selector));
        const entered = callers.map(() => 0);
        const swizzler = new ObjcSwizzler(IDLE_MS);
        const value = Memory.alloc(8);
        try {
          filters.forEach((callerFilter, i) =>
            swizzler.add(handle, ObjC.api.method_getImplementation(handle), callTypes, { ...swizzledHook(() => entered[i]++), callerFilter }),
          );
          invoke(
            target,
            selector,
            argTypes.map(() => value),
          );
        } finally {
          expect(await swizzler.restoreAll(5000)).toBe(true);
          filters.forEach((filter) => filter.dispose());
          target.release();
        }
        expect(entered).toEqual([1, 0, 0]);
      });
    }

    it(
      "records a stack trace that starts with the code that sent the message",
      async () => {
        const swizzler = new ObjcSwizzler(IDLE_MS);
        const stackTraces: HookStackTrace[] = [];
        const [two, three] = [Memory.alloc(8).writeInt(2), Memory.alloc(8).writeInt(3)];
        swizzler.add(method(), original, TWO_INTS, tracingHook(stackTraces));
        try {
          invoke(instance, "add:to:", [two, three]);
        } finally {
          expect(await swizzler.restoreAll(5000)).toBe(true);
        }

        expect(stackTraces).toHaveLength(1);
        const modules = stackTraces[0].native.map((frame) => /\(([^:]+):/.exec(frame)?.[1]);
        // -[NSInvocation invokeWithTarget:], -[NSInvocation invoke] and __invoking___
        expect(modules.slice(0, 3)).toEqual(Array(3).fill("CoreFoundation"));
        expect(modules.length).toBeGreaterThan(3);
      },
      FIRST_SYMBOL_TIMEOUT_MS,
    );

    describe("with swizzled callers", () => {
      const NSInvocation = ObjC.classes.NSInvocation;
      // -[NSInvocation invokeWithTarget:] calls -[NSInvocation invoke], which calls __invoking___.
      const CALLERS: [name: string, encodedArgTypes: string[]][] = [
        ["- invoke", []],
        ["- invokeWithTarget:", ["id"]],
      ];

      async function whileSwizzled<T>(callers: typeof CALLERS, run: () => T | Promise<T>): Promise<T> {
        const swizzler = new ObjcSwizzler(IDLE_MS);
        for (const [name, encodedArgTypes] of callers) {
          const { handle } = NSInvocation[name];
          const types = swizzleCallTypes({ encodedArgTypes, encodedReturnType: "void" })!;
          swizzler.add(
            handle,
            ObjC.api.method_getImplementation(handle),
            types,
            swizzledHook(() => {}),
          );
        }
        try {
          return await run();
        } finally {
          expect(await swizzler.restoreAll(5000)).toBe(true);
        }
      }

      it(
        "records the same frames as without these hooks",
        async () => {
          const swizzler = new ObjcSwizzler(IDLE_MS);
          const stackTraces: HookStackTrace[] = [];
          const args = [Memory.alloc(8).writeInt(2), Memory.alloc(8).writeInt(3)];
          swizzler.add(method(), original, TWO_INTS, tracingHook(stackTraces));
          try {
            const call = () => invoke(instance, "add:to:", args);
            for (const callers of [[], CALLERS.slice(0, 1), CALLERS.slice(1), CALLERS]) await whileSwizzled(callers, call);
          } finally {
            expect(await swizzler.restoreAll(5000)).toBe(true);
          }

          const [plain, ...hooked] = stackTraces.map(({ native }) => native.slice(0, 3));
          expect(plain[1]).toContain("-[NSInvocation invoke]");
          expect(plain[2]).toContain("-[NSInvocation invokeWithTarget:]");
          expect(hooked).toEqual([plain, plain, plain]);
        },
        FIRST_SYMBOL_TIMEOUT_MS,
      );

      itWithInterceptor(
        "records the same frames in a hook of the Interceptor",
        async () => {
          const traces: string[][] = [];
          const tid = Process.getCurrentThreadId();
          const target = ObjC.classes.NSObject.alloc().init();
          const listener = Interceptor.attach(ObjC.classes.NSObject["- hash"].implementation, {
            onEnter(args) {
              if (this.threadId === tid && args[0].equals(target.handle)) traces.push(nativeStackFrames(this.context, 8).slice(0, 3));
            },
          });
          try {
            while (traces.length === 0) {
              invoke(target, "hash", []);
              await sleepMilliseconds(5);
            }
            traces.length = 0;
            for (const callers of [[], CALLERS]) await whileSwizzled(callers, () => invoke(target, "hash", []));
          } finally {
            listener.detach();
            target.release();
          }

          expect(traces).toHaveLength(2);
          expect(traces[0][2]).toContain("-[NSInvocation invokeWithTarget:]");
          expect(traces[1]).toEqual(traces[0]);
        },
        FIRST_SYMBOL_TIMEOUT_MS,
      );
    });

    it("is checked without a stack walk, so also on a signal stack", async () => {
      let checks = 0;
      const swizzler = new ObjcSwizzler(IDLE_MS, () => {
        checks++;
        return "signal-stack";
      });
      let entered = 0;
      const filtered = (matches: boolean): SwizzledObjcHook => ({
        ...swizzledHook(() => entered++),
        hook: {} as ObjcHook,
        callerFilter: { matches: () => matches } as unknown as NativeCallerFilter,
      });
      const [recorded, dropped] = [filtered(true), filtered(false)];
      swizzler.add(method(), original, TWO_INTS, recorded);
      swizzler.add(method(), original, TWO_INTS, dropped);

      expect(instance.add_to_(2, 3)).toBe(5);

      expect(await swizzler.restoreAll(5000)).toBe(true);
      expect(entered).toBe(1);
      expect(checks).toBe(0);
      expect([recorded, dropped].map(({ hook }) => hook.filteredCalls ?? 0)).toEqual([0, 1]);
    });
  });

  describe("on a signal stack or with little stack left", () => {
    for (const unsafeContext of ["signal-stack", "low-stack"] as const) {
      it(`skips the stack trace with ${unsafeContext}`, async () => {
        const swizzler = new ObjcSwizzler(IDLE_MS, () => unsafeContext);
        const stackTraces: HookStackTrace[] = [];
        swizzler.add(method(), original, TWO_INTS, tracingHook(stackTraces));

        expect(instance.add_to_(2, 3)).toBe(5);

        expect(await swizzler.restoreAll(5000)).toBe(true);
        expect(stackTraces).toEqual([{ java: [], native: [], skipped: unsafeContext }]);
      });
    }

    it(
      "has as many frames as each hook of the method wants",
      async () => {
        const swizzler = new ObjcSwizzler(IDLE_MS, () => undefined);
        const [short, long]: HookStackTrace[][] = [[], []];
        swizzler.add(method(), original, TWO_INTS, tracingHook(short, 1));
        swizzler.add(method(), original, TWO_INTS, tracingHook(long));

        expect(instance.add_to_(2, 3)).toBe(5);

        expect(await swizzler.restoreAll(5000)).toBe(true);
        expect(long[0].native.length).toBeGreaterThan(1);
        expect(short[0].native).toEqual(long[0].native.slice(0, 1));
      },
      FIRST_SYMBOL_TIMEOUT_MS,
    );

    it("checks once per call, with an address on the calling thread's stack", async () => {
      const contexts: (CpuContext | undefined)[] = [];
      const swizzler = new ObjcSwizzler(IDLE_MS, (ctx?: CpuContext): UnsafeContext | undefined => {
        contexts.push(ctx);
        return "low-stack";
      });
      const stackTraces: HookStackTrace[] = [];
      swizzler.add(method(), original, TWO_INTS, tracingHook(stackTraces));
      swizzler.add(method(), original, TWO_INTS, tracingHook(stackTraces));

      expect(instance.add_to_(2, 3)).toBe(5);

      expect(await swizzler.restoreAll(5000)).toBe(true);
      expect(stackTraces.map((stackTrace) => stackTrace.skipped)).toEqual(["low-stack", "low-stack"]);
      expect(contexts.length).toBe(1);
      const bounds = stackBounds()!;
      const sp = contexts[0]!.sp;
      expect(sp.compare(bounds.low) >= 0 && sp.compare(bounds.high) < 0).toBe(true);
    });

    it("doesn't walk the stack for a hook that drops the call by its arguments", async () => {
      let checks = 0;
      const swizzler = new ObjcSwizzler(IDLE_MS, () => {
        checks++;
        return undefined;
      });
      let entered = 0;
      swizzler.add(method(), original, TWO_INTS, { ...swizzledHook(() => entered++), needsStackTrace: true, maxStackFrames: 8 });

      expect(instance.add_to_(2, 3)).toBe(5);

      expect(await swizzler.restoreAll(5000)).toBe(true);
      expect(entered).toBe(1);
      expect(checks).toBe(0);
    });

    it("doesn't check calls when no hook walks the stack", async () => {
      let checks = 0;
      const swizzler = new ObjcSwizzler(IDLE_MS, () => {
        checks++;
        return "signal-stack";
      });
      let entered = 0;
      swizzler.add(
        method(),
        original,
        TWO_INTS,
        swizzledHook(() => entered++),
      );

      expect(instance.add_to_(2, 3)).toBe(5);

      expect(await swizzler.restoreAll(5000)).toBe(true);
      expect(entered).toBe(1);
      expect(checks).toBe(0);
    });
  });
});
