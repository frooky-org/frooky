import Java from "frida-java-bridge";
import type { FrookyAgent } from "../../../FrookyAgent";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../../shared/defaultValues";
import type { JavaHookTarget } from "../../../shared/output/frookyOutput";
import type { JavaHookDeclaration } from "../../../shared/hook/hookDeclaration";
import { normalizeInputParams } from "../../../shared/input/inputDecodableTypes";
import type { JavaHook } from "./javaHook";
import type { DecoderChoice, HookSettings } from "../../../shared/frookySettings";
import { logger } from "../../../shared/logger";
import type { PlatformStackTrace } from "../../../shared/platformStackTrace";
import { FilterMismatchError, formatHashCode, sleepMilliseconds } from "../../../shared/utils";
import { filteredCallCount } from "../../../shared/hook/hook";
import type { JavaHookEvent } from "./javaHookEvent";
import { AndroidStackTrace } from "../../androidStackTrace";
import type { AgentContext } from "../../../shared/hook/agentContext";
import { JavaHookManager } from "./javaHookManager";
import type { Resolution, Waiting, LaterHooks } from "../../../shared/hook/hookManager";
import { isWaiting } from "../../../shared/hook/hookManager";

// Java.registerClass() writes a file, for which an app needs a folder of its own, and it changes the class loader.
function registerTestClass(spec: Java.ClassSpec): Java.Wrapper {
  const { loader } = Java.classFactory;
  Java.classFactory.cacheDir = `/data/data/${Java.use("android.app.ActivityThread").currentPackageName()}/cache`;
  const testClass = Java.registerClass(spec);
  (Java.classFactory as { loader: Java.Wrapper | null }).loader = loader;
  return testClass;
}

// prepareDetach() waits this long at least. In a test, hardly any thread of the app calls what it hooks.
const IDLE_MS = 100;
const createTestHookManager = (stackTrace: PlatformStackTrace, agent: AgentContext) => new JavaHookManager(stackTrace, agent, IDLE_MS);

// resolveHooks() installs nothing, so it can run against always-loaded classes like java.lang.String
const stackTrace: PlatformStackTrace = { build: () => ({ java: [], native: [] }) };
const frookyAgent = {} as FrookyAgent;

// true if `promise` hasn't settled within 100 ms
async function isPending(promise: Promise<unknown>): Promise<boolean> {
  return Promise.race([promise.then(() => false), sleepMilliseconds(100).then(() => true)]);
}

// what a Resolution that waits for its class or module waits on: `waiting` settles once that loads
async function waitingOf<T>(resolution: Resolution<T>): Promise<Waiting<T>> {
  const result = await resolution;
  if (!isWaiting(result)) throw new Error("expected the hook to wait for its class or module");
  return result;
}

// the result of a Resolution, also one that comes later
async function eventually<T>(resolution: Resolution<T>): Promise<T> {
  const result = await resolution;
  return isWaiting(result) ? result.waiting : result;
}

// the results of Resolutions that the first lookup or the lookups at targetReady decide
async function resultsOf<T>(resolutions: Resolution<T>[]): Promise<T[]> {
  return Promise.all(
    resolutions.map(async (resolution) => {
      const result = await resolution;
      if (isWaiting(result)) throw new Error("expected a result, not a hook that waits for its class or module");
      return result;
    }),
  );
}

function javaHook(javaClass: string, method: string): JavaHookDeclaration {
  return { javaClass, method, hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS };
}

const greetMethod = { greet: { returnType: "java.lang.String", argumentTypes: [], implementation: () => "hi" } };

// the declaring class of each hook
function holders(hooks: JavaHook[] | null): string[] {
  return (hooks ?? []).map((hook) => hook.method.holder.$className);
}

// LaterHooks that records what it is given, by declaration index, and `remove(i)`, which removes declaration `i`
function removableLaterHooks(): LaterHooks<JavaHook[]> & { added: [number, JavaHook[]][]; remove: (index?: number) => void } {
  const removed = new Set<number>();
  const cancellations = new Map<number, (() => void)[]>();
  const later = {
    added: [] as [number, JavaHook[]][],
    wanted: (index: number) => !removed.has(index),
    installed: (index: number, hooks: JavaHook[]) => {
      later.added.push([index, hooks]);
    },
    onRemoved: (index: number, cancel: () => void) => {
      if (removed.has(index)) cancel();
      else cancellations.set(index, [...(cancellations.get(index) ?? []), cancel]);
    },
    remove: (index = 0) => {
      removed.add(index);
      for (const cancel of cancellations.get(index) ?? []) cancel();
      cancellations.delete(index);
    },
  };
  return later;
}

function identityHashCode(object: Java.Wrapper): number {
  return Java.use("java.lang.System").identityHashCode(object);
}

describe("JavaHookManager", () => {
  describe("resolveHooks()", () => {
    it("resolves an exact javaClass and hooks all overloads of the method", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);

      const results = await resultsOf(await manager.resolveHooks([javaHook("java.lang.String", "length")]));

      expect(results).toHaveLength(1);
      const hooks = results[0] as JavaHook[];
      expect(hooks).not.toBeNull();
      expect(hooks.length).toBeGreaterThan(0);
      for (const hook of hooks) expect(hook.methodName).toBe("length");
    });

    it("hooks every overload of a method that has more than one", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);

      const results = await resultsOf(await manager.resolveHooks([javaHook("java.lang.String", "indexOf")]));

      const hooks = results[0] as JavaHook[];
      expect(hooks).not.toBeNull();
      expect(hooks.length).toBeGreaterThan(1);
      for (const hook of hooks) expect(hook.methodName).toBe("indexOf");
    });

    it("keeps waiting for a javaClass that no class loader has", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      try {
        const [result] = await manager.resolveHooks([javaHook("com.frooky.test.DoesNotExist", "foo")]);

        expect(await isPending((await waitingOf(result)).waiting)).toBe(true);
      } finally {
        await manager.prepareDetach();
      }
    });

    it("installs the hooks of a class in a class loader created later while the class loader is created", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      const registerHooks = spyOn(manager, "registerHooks");
      const javaClass = `com.frooky.test.LateClass${Date.now()}`;
      try {
        const [result] = await manager.resolveHooks([javaHook(javaClass, "greet")], undefined, removableLaterHooks());
        expect(registerHooks).not.toHaveBeenCalled();
        // in a new DexClassLoader, which Java.use() doesn't search
        registerTestClass({ name: javaClass, methods: { greet: { returnType: "java.lang.String", argumentTypes: [], implementation: () => "hi" } } });

        // no await since registerTestClass(): the hook was installed while its class loader was created
        expect(registerHooks).toHaveBeenCalledTimes(1);
        const hooks = (await eventually(result))!;
        expect(hooks[0].method.holder.$className).toBe(javaClass);
        expect(manager.registerHooks(hooks)).toBe(1);
      } finally {
        registerHooks.mockRestore();
        await manager.prepareDetach();
      }
    });

    it("installs the hooks of a wildcard match in a class loader created later while the class loader is created", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      const registerHooks = spyOn(manager, "registerHooks");
      const javaPackage = `com.frooky.test.late${Date.now()}`;
      try {
        const [result] = await manager.resolveHooks([javaHook(`${javaPackage}.*`, "greet")], undefined, removableLaterHooks());
        expect(registerHooks).not.toHaveBeenCalled();
        registerTestClass({
          name: `${javaPackage}.LateClass`,
          methods: { greet: { returnType: "java.lang.String", argumentTypes: [], implementation: () => "hi" } },
        });

        // no await since registerTestClass(): the hook was installed while its class loader was created
        expect(registerHooks).toHaveBeenCalledTimes(1);
        const hooks = (await eventually(result))!;
        expect(hooks.map((hook) => hook.method.holder.$className)).toEqual([`${javaPackage}.LateClass`]);
      } finally {
        registerHooks.mockRestore();
        await manager.prepareDetach();
      }
    });

    it("finds a class with `classLoader` only in instances of that class loader, when one of them loads it", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      const registerHooks = spyOn(manager, "registerHooks");
      const suffix = Date.now();
      const target = registerTestClass({
        name: `com.frooky.test.PluginClass${suffix}`,
        methods: { greet: { returnType: "java.lang.String", argumentTypes: [], implementation: () => "hi" } },
      });
      // a custom class loader that doesn't extend BaseDexClassLoader and returns the plugin class
      const pluginLoader = registerTestClass({
        name: `com.frooky.test.PluginLoader${suffix}`,
        superClass: Java.use("java.lang.ClassLoader"),
        methods: {
          loadClass: [
            {
              returnType: "java.lang.Class",
              argumentTypes: ["java.lang.String"],
              implementation: (name: string) => (name === target.$className ? target.class : null),
            },
          ],
        },
      });
      try {
        const declaration = { ...javaHook(target.$className, "greet"), classLoader: pluginLoader.$className };
        const [result] = await manager.resolveHooks([declaration], undefined, removableLaterHooks());
        // the class exists in its own class loader, but no instance of the custom class loader loaded it yet
        const { waiting } = await waitingOf(result);
        expect(await isPending(waiting)).toBe(true);
        expect(registerHooks).not.toHaveBeenCalled();
        pluginLoader.$new().loadClass(target.$className);

        // no await since loadClass(): the hook was installed before loadClass() returned the class
        expect(registerHooks).toHaveBeenCalledTimes(1);
        const hooks = (await waiting)!;
        expect(hooks[0].method.holder.$className).toBe(target.$className);
      } finally {
        registerHooks.mockRestore();
        await manager.prepareDetach();
      }
    });

    it("keeps matching a wildcard javaClass in the class loaders created later, and passes their hooks to LaterHooks", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      const later = removableLaterHooks();
      const javaPackage = `com.frooky.test.later${Date.now()}`;
      try {
        const [result] = await manager.resolveHooks([javaHook(`${javaPackage}.*`, "greet")], undefined, later);
        const { waiting } = await waitingOf(result);
        // each in a class loader of its own
        registerTestClass({ name: `${javaPackage}.First`, methods: greetMethod });
        registerTestClass({ name: `${javaPackage}.Second`, methods: greetMethod });

        const first = await waiting;
        expect(holders(first)).toEqual([`${javaPackage}.First`]);
        expect(later.added.map(([index, hooks]) => [index, holders(hooks)])).toEqual([[0, [`${javaPackage}.Second`]]]);
        expect(manager.describeInstalledHook(later.added[0][1][0])).toBe(`${javaPackage}.Second.greet`);

        later.remove();
        registerTestClass({ name: `${javaPackage}.Third`, methods: greetMethod });
        expect(later.added).toHaveLength(1);
      } finally {
        await manager.prepareDetach();
      }
    });

    it("keeps matching a wildcard javaClass with `classLoader` in every class an instance of it loads, each class once", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      const registerHooks = spyOn(manager, "registerHooks");
      const later = removableLaterHooks();
      const suffix = Date.now();
      const javaPackage = `com.frooky.test.plugin${suffix}`;
      const classes = ["First", "Second"].map((name) => registerTestClass({ name: `${javaPackage}.${name}`, methods: greetMethod }));
      const pluginLoader = registerTestClass({
        name: `com.frooky.test.WildcardPluginLoader${suffix}`,
        superClass: Java.use("java.lang.ClassLoader"),
        methods: {
          loadClass: [
            {
              returnType: "java.lang.Class",
              argumentTypes: ["java.lang.String"],
              implementation: (name: string) => classes.find((javaClass) => javaClass.$className === name)?.class ?? null,
            },
          ],
        },
      });
      try {
        const [result] = await manager.resolveHooks(
          [{ ...javaHook(`${javaPackage}.*`, "greet"), classLoader: pluginLoader.$className }],
          undefined,
          later,
        );
        const { waiting } = await waitingOf(result);
        const loader = pluginLoader.$new();
        loader.loadClass(`${javaPackage}.First`);
        loader.loadClass(`${javaPackage}.First`);
        loader.loadClass(`${javaPackage}.Second`);

        expect(holders(await waiting)).toEqual([`${javaPackage}.First`]);
        expect(later.added.map(([index, hooks]) => [index, holders(hooks)])).toEqual([[0, [`${javaPackage}.Second`]]]);
        expect(registerHooks).toHaveBeenCalledTimes(2);
      } finally {
        registerHooks.mockRestore();
        await manager.prepareDetach();
      }
    });

    it("stops looking for a class once every declaration that waits for it is removed", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      const registerHooks = spyOn(manager, "registerHooks");
      const later = removableLaterHooks();
      const javaClass = `com.frooky.test.RemovedWhileWaiting${Date.now()}`;
      try {
        const [kept, removed] = await manager.resolveHooks([javaHook(javaClass, "greet"), javaHook(javaClass, "greet")], undefined, later);
        const keptWaiting = (await waitingOf(kept)).waiting;
        const removedWaiting = (await waitingOf(removed)).waiting;
        later.remove(1);
        registerTestClass({ name: javaClass, methods: greetMethod });

        // the other declaration still waited for the class
        expect(holders(await keptWaiting)).toEqual([javaClass]);
        expect(await removedWaiting).toBeNull();
        expect(registerHooks).toHaveBeenCalledTimes(1);

        const otherClass = `${javaClass}Other`;
        const otherLater = removableLaterHooks();
        const [result] = await manager.resolveHooks([javaHook(otherClass, "greet")], undefined, otherLater);
        const { waiting } = await waitingOf(result);
        otherLater.remove();
        registerTestClass({ name: otherClass, methods: greetMethod });

        expect(registerHooks).toHaveBeenCalledTimes(1);
        expect(await isPending(waiting)).toBe(true);
      } finally {
        registerHooks.mockRestore();
        await manager.prepareDetach();
      }
    });

    it("settles the Resolution of a lookup stopped before targetReady as waiting", async () => {
      const agent = { targetReady: new Promise<void>(() => {}) } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const later = removableLaterHooks();
      try {
        const [result] = await manager.resolveHooks([javaHook("com.frooky.test.*.NeverLoaded", "greet")], undefined, later);
        expect(await isPending(result as Promise<unknown>)).toBe(true);

        later.remove();

        expect(await isPending((await waitingOf(result)).waiting)).toBe(true);
      } finally {
        await manager.prepareDetach();
      }
    });

    it("returns null when the method does not exist on an otherwise resolved class", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);

      const results = await resultsOf(await manager.resolveHooks([javaHook("java.lang.String", "thisMethodDoesNotExist")]));

      expect(results).toEqual([null]);
    });

    it("resolves a wildcard javaClass to every matching class", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      try {
        // CRC32 and Adler32 both declare getValue(), and '*' matches one segment only: it doesn't reach
        // classes in subpackages. Matches are installed right away, so not on methods the app calls all the time.
        const results = await resultsOf(await manager.resolveHooks([javaHook("java.util.zip.*", "getValue")]));

        const hooks = results[0] as JavaHook[];
        expect(hooks).not.toBeNull();
        const classes = hooks.map((hook) => hook.method.holder.$className);
        expect(classes.length).toBeGreaterThan(0);
        for (const name of classes) expect(name).toMatch(/^java\.util\.zip\.[^.]+$/);
      } finally {
        await manager.prepareDetach();
      }
    });

    it("keeps waiting for a wildcard javaClass that matches no class", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      try {
        const [result] = await manager.resolveHooks([javaHook("com.frooky.test.*.DoesNotExist", "foo")]);

        expect(await isPending((await waitingOf(result)).waiting)).toBe(true);
      } finally {
        await manager.prepareDetach();
      }
    });

    it("processes hooks for different classes independently", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);

      const results = await resultsOf(await manager.resolveHooks([javaHook("java.lang.String", "length"), javaHook("java.lang.Object", "hashCode")]));

      expect(results).toHaveLength(2);
      for (const hooks of results) expect(hooks?.length).toBeGreaterThan(0);
    });

    it("resolves returns with the method's return type and the declared decoder settings", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      const returnSettings = { ...DEFAULT_DECODER_SETTINGS, decoder: "hex" as const };
      const hook: JavaHookDeclaration = {
        javaClass: "java.lang.String",
        method: "indexOf",
        hookSettings: DEFAULT_HOOK_SETTINGS,
        decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
        params: normalizeInputParams(["int"]),
        returns: returnSettings,
      };

      const results = await resultsOf(await manager.resolveHooks([hook]));
      const hooks = results[0] as JavaHook[];

      expect(hooks).toHaveLength(1);
      expect(hooks[0].returns).toEqual({
        type: "int",
        declaringClass: Java.use("java.lang.String"),
        settings: returnSettings,
      });
    });

    it("falls back to the hook's decoderSettings on returns when the hook does not declare returns", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      const hook: JavaHookDeclaration = {
        javaClass: "java.lang.String",
        method: "indexOf",
        hookSettings: DEFAULT_HOOK_SETTINGS,
        decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
        params: normalizeInputParams(["int"]),
      };

      const results = await resultsOf(await manager.resolveHooks([hook]));
      const hooks = results[0] as JavaHook[];

      expect(hooks).toHaveLength(1);
      expect(hooks[0].returns).toEqual({
        type: "int",
        declaringClass: Java.use("java.lang.String"),
        settings: DEFAULT_BASE_DECODER_SETTINGS,
      });
    });
  });

  // These hook java.lang.Integer.reverse(int), which only the test calls, and revert their hooks.
  describe("registerHooks() / unregisterHooks()", () => {
    // The bridge frees those of its wrappers only once the JS thread is idle, and Android ends an app with more than 51,200.
    it("creates hardly more global references for more hooks, so that thousands can be installed at once", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      const env = Object.getPrototypeOf(Java.vm.getEnv()) as { newGlobalRef: (object: NativePointer) => NativePointer };
      const newGlobalRefSpy = spyOn(env, "newGlobalRef");
      const hook = async (method: string) => {
        newGlobalRefSpy.mockClear();
        const [hooks] = await resultsOf(await manager.resolveHooks([javaHook("java.util.GregorianCalendar", method)]));
        return { hooked: manager.registerHooks(hooks!), references: newGlobalRefSpy.mock.calls.length };
      };
      try {
        // The first lookup reads the class loaders.
        await hook("getTime");
        const one = await hook("getTimeInMillis");
        const all = await hook("*");

        expect(all.hooked - one.hooked).toBeGreaterThan(50);
        expect(all.references - one.references).toBeLessThan((all.hooked - one.hooked) / 2);
      } finally {
        newGlobalRefSpy.mockRestore();
        await manager.prepareDetach();
      }
    });

    // the stack trace limit tells apart which hooks ran; a hook with a callerFilter never matches
    function setup() {
      const calledLimits: number[] = [];
      const recordingStackTrace: PlatformStackTrace = {
        build: (settings: HookSettings) => {
          if (settings.callerFilter) throw new FilterMismatchError();
          calledLimits.push(settings.maxStackFrames);
          return { java: [], native: [] };
        },
      };
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(recordingStackTrace, agent);
      const declare = (maxStackFrames: number, hookSettings: Partial<HookSettings> = {}): JavaHookDeclaration => ({
        ...javaHook("java.lang.Integer", "reverse"),
        hookSettings: { ...DEFAULT_HOOK_SETTINGS, maxStackFrames, ...hookSettings },
      });
      const resolve = async (maxStackFrames: number, hookSettings: Partial<HookSettings> = {}) => {
        const [hooks] = await resultsOf(await manager.resolveHooks([declare(maxStackFrames, hookSettings)]));
        return hooks as JavaHook[];
      };
      const reverse = (value: number): number => Java.use("java.lang.Integer").reverse(value);
      const addEventToLog = agent.addEventToLog as unknown as Mock;
      return { manager, declare, resolve, reverse, calledLimits, addEventToLog };
    }

    it("reverts the method to its original implementation", async () => {
      const { manager, resolve, reverse, calledLimits } = setup();
      const hooks = await resolve(1);

      expect(manager.registerHooks(hooks)).toBe(1);
      expect(reverse(1)).toBe(-2147483648);
      expect(calledLimits).toEqual([1]);

      manager.unregisterHooks(hooks);
      expect(hooks[0].method.implementation).toBeNull();
      expect(reverse(1)).toBe(-2147483648);
      expect(calledLimits).toEqual([1]);
    });

    it("skips a hook with a slice of a value without parts, warns once and installs the others", async () => {
      const { manager, declare, resolve, reverse, calledLimits } = setup();
      const [invalid] = await resultsOf(
        await manager.resolveHooks([{ ...declare(1), params: normalizeInputParams([["int", "value", { slice: { length: 2 } }]]) }]),
      );
      const hooks = [...(invalid as JavaHook[]), ...(await resolve(2))];
      const warnSpy = spyOn(logger, "warn");
      try {
        expect(manager.registerHooks(hooks)).toBe(1);
        expect(manager.registerHooks(hooks)).toBe(1);
        expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
          "Failed to hook java.lang.Integer.reverse: Error: 'slice' doesn't work on int 'value', only on arrays, buffers and pointers. To shorten the output, use 'maxLength' or 'maxItems'",
        ]);
        reverse(1);
        expect(calledLimits).toEqual([2]);
      } finally {
        warnSpy.mockRestore();
        manager.unregisterHooks(hooks);
        await manager.prepareDetach();
      }
    });

    it("drops and counts the calls whose argument doesn't match the argFilter, and records the others", async () => {
      const { manager, declare, reverse, addEventToLog } = setup();
      const [hooks] = await resultsOf(
        await manager.resolveHooks([{ ...declare(0), params: normalizeInputParams([["int", "value", { argFilter: { equals: 7 } }]]) }]),
      );
      const [hook] = hooks as JavaHook[];
      manager.registerHooks([hook]);
      try {
        expect(reverse(1)).toBe(-2147483648);
        expect(reverse(2)).toBe(1073741824);
        expect(addEventToLog).not.toHaveBeenCalled();
        expect(filteredCallCount(hook)).toBe(2);

        expect(reverse(7)).toBe(-536870912);
        expect(addEventToLog).toHaveBeenCalledTimes(1);
        expect(filteredCallCount(hook)).toBe(2);
      } finally {
        manager.unregisterHooks([hook]);
        await manager.prepareDetach();
      }
    });

    it("checks the argFilter of an `out` parameter after the call", async () => {
      const { manager, addEventToLog } = setup();
      const params = normalizeInputParams([["[Ljava.lang.Object;", "target", { direction: "out", argFilter: { equals: "b" } }]]);
      const [hooks] = await resultsOf(await manager.resolveHooks([{ ...javaHook("java.util.Vector", "copyInto"), params }]));
      const [hook] = hooks as JavaHook[];
      manager.registerHooks([hook]);
      try {
        for (const element of ["a", "b"]) {
          const vector = Java.use("java.util.Vector").$new();
          vector.add(Java.use("java.lang.String").$new(element));
          vector.copyInto(Java.array("java.lang.Object", [null]));
        }

        const recorded = addEventToLog.mock.calls.map(([event]) => (event as JavaHookEvent).argsOut![0].value);
        expect(recorded).toEqual([[{ type: "java.lang.String", value: "b" }]]);
        expect(filteredCallCount(hook)).toBe(1);
      } finally {
        manager.unregisterHooks([hook]);
        await manager.prepareDetach();
      }
    });

    it("drops and counts the calls whose return value doesn't match the returnFilter, and records the others", async () => {
      const { manager, declare, reverse, addEventToLog } = setup();
      const [hooks] = await resultsOf(
        await manager.resolveHooks([{ ...declare(0), returns: { ...DEFAULT_DECODER_SETTINGS, returnFilter: { equals: -536870912 } } }]),
      );
      const [hook] = hooks as JavaHook[];
      manager.registerHooks([hook]);
      try {
        expect(reverse(1)).toBe(-2147483648);
        expect(addEventToLog).not.toHaveBeenCalled();
        expect(filteredCallCount(hook)).toBe(1);

        expect(reverse(7)).toBe(-536870912);
        expect(addEventToLog).toHaveBeenCalledTimes(1);
        expect(filteredCallCount(hook)).toBe(1);
      } finally {
        manager.unregisterHooks([hook]);
        await manager.prepareDetach();
      }
    });

    it("compares the constants of a class by their numbers in an argFilter and a returnFilter", async () => {
      const ofCipher = { constant: { class: "javax.crypto.Cipher", names: "*_MODE" } };
      const ofInteger = { constant: { class: "java.lang.Integer", names: "M*_VALUE" } };
      const ofList = { constant: { class: "javax.crypto.Cipher", names: ["*_MODE", "PUBLIC_KEY"] } };
      const { manager, declare, reverse, addEventToLog } = setup();
      const declarations = [
        { ...declare(0), params: normalizeInputParams([["int", "value", { decoder: ofCipher, argFilter: { max: 1 } }]]) },
        { ...declare(0), params: normalizeInputParams([["int", "value", { decoder: ofList, argFilter: { equals: "PUBLIC_KEY" } }]]) },
        { ...declare(0), returns: { ...DEFAULT_DECODER_SETTINGS, decoder: ofInteger, returnFilter: { equals: -2147483648 } } },
      ];
      for (const declaration of declarations) {
        const [[hook]] = (await resultsOf(await manager.resolveHooks([declaration]))) as JavaHook[][];
        manager.registerHooks([hook]);
        try {
          addEventToLog.mockClear();
          for (const value of [1, 2, 3]) reverse(value);
          expect(addEventToLog).toHaveBeenCalledTimes(1);
          expect(filteredCallCount(hook)).toBe(2);
        } finally {
          manager.unregisterHooks([hook]);
        }
      }
      await manager.prepareDetach();
    });

    it("names the constants as the hooked class has them if several class loaders have a class of this name", async () => {
      // package frooky.test.plugin;
      // interface Flags { int FIRST = 1; int SECOND = 2; }
      // class Api {
      //   static final int READ = 1;
      //   static final int WRITE = 2;
      //   static int open(int mode) { return mode; }
      //   static int send(int flag) { return flag; }
      // }
      // And the same with 2, 1, 2 and 1.
      const plugins = [
        "ZGV4CjAzOADVe/MiVaa/5NtWLFfeiD6P76D2rsKA2S9MAwAAcAAAAHhWNBIAAAAAAAAAAKwCAAAOAAAAcAAAAAUAAACoAAAAAgAAALwAAAAEAAAA1AAAAAQAAAD0AAAAAgAAABQBAAD4AQAAVAEAAJoBAACiAQAAqQEAAKwBAACwAQAAygEAAOYBAAD6AQAAAAIAAAgCAAALAgAAEgIAABgCAAAeAgAAAgAAAAQAAAAFAAAABgAAAAkAAAADAAAAAAAAAJQBAAAJAAAABAAAAAAAAAABAAAABwAAAAEAAAAKAAAAAgAAAAEAAAACAAAACAAAAAEAAQAAAAAAAQAAAAsAAAABAAAADAAAAAMAAQAAAAAAAQAAAAAAAAADAAAAAAAAAP////8AAAAAiAIAAKYCAAACAAAAAAYAAAMAAAAAAAAA/////wAAAACeAgAApgIAAAEAAQAAAAAAAAAAAAEAAAAPAAAAAQABAAAAAAAAAAAAAQAAAA8AAAABAAEAAQAAAAAAAAAEAAAAcBADAAAADgABAAAAAAAGPGluaXQ+AAVGSVJTVAABSQACSUkAGExmcm9va3kvdGVzdC9wbHVnaW4vQXBpOwAaTGZyb29reS90ZXN0L3BsdWdpbi9GbGFnczsAEkxqYXZhL2xhbmcvT2JqZWN0OwAEUkVBRAAGU0VDT05EAAFWAAVXUklURQAEb3BlbgAEc2VuZABofn5EOHsiYmFja2VuZCI6ImRleCIsImNvbXBpbGF0aW9uLW1vZGUiOiJyZWxlYXNlIiwiaGFzLWNoZWNrc3VtcyI6ZmFsc2UsIm1pbi1hcGkiOjI2LCJ2ZXJzaW9uIjoiOS4zLjE2In0AAgADAAAYARgAgIAE/AIBCNQCAQjoAgIAAAACGQEZAgQBBAIADQAAAAAAAAABAAAAAAAAAAEAAAAOAAAAcAAAAAIAAAAFAAAAqAAAAAMAAAACAAAAvAAAAAQAAAAEAAAA1AAAAAUAAAAEAAAA9AAAAAYAAAACAAAAFAEAAAEgAAADAAAAVAEAAAEQAAABAAAAlAEAAAIgAAAOAAAAmgEAAAAgAAACAAAAiAIAAAUgAAABAAAApgIAAAAQAAABAAAArAIAAA==",
        "ZGV4CjAzOADYdpMXjB08OjgvI1DaDVSRoTrBZSA1i19MAwAAcAAAAHhWNBIAAAAAAAAAAKwCAAAOAAAAcAAAAAUAAACoAAAAAgAAALwAAAAEAAAA1AAAAAQAAAD0AAAAAgAAABQBAAD4AQAAVAEAAJoBAACiAQAAqQEAAKwBAACwAQAAygEAAOYBAAD6AQAAAAIAAAgCAAALAgAAEgIAABgCAAAeAgAAAgAAAAQAAAAFAAAABgAAAAkAAAADAAAAAAAAAJQBAAAJAAAABAAAAAAAAAABAAAABwAAAAEAAAAKAAAAAgAAAAEAAAACAAAACAAAAAEAAQAAAAAAAQAAAAsAAAABAAAADAAAAAMAAQAAAAAAAQAAAAAAAAADAAAAAAAAAP////8AAAAAiAIAAKYCAAACAAAAAAYAAAMAAAAAAAAA/////wAAAACeAgAApgIAAAEAAQAAAAAAAAAAAAEAAAAPAAAAAQABAAAAAAAAAAAAAQAAAA8AAAABAAEAAQAAAAAAAAAEAAAAcBADAAAADgABAAAAAAAGPGluaXQ+AAVGSVJTVAABSQACSUkAGExmcm9va3kvdGVzdC9wbHVnaW4vQXBpOwAaTGZyb29reS90ZXN0L3BsdWdpbi9GbGFnczsAEkxqYXZhL2xhbmcvT2JqZWN0OwAEUkVBRAAGU0VDT05EAAFWAAVXUklURQAEb3BlbgAEc2VuZABofn5EOHsiYmFja2VuZCI6ImRleCIsImNvbXBpbGF0aW9uLW1vZGUiOiJyZWxlYXNlIiwiaGFzLWNoZWNrc3VtcyI6ZmFsc2UsIm1pbi1hcGkiOjI2LCJ2ZXJzaW9uIjoiOS4zLjE2In0AAgADAAAYARgAgIAE/AIBCNQCAQjoAgIAAAACGQEZAgQCBAEADQAAAAAAAAABAAAAAAAAAAEAAAAOAAAAcAAAAAIAAAAFAAAAqAAAAAMAAAACAAAAvAAAAAQAAAAEAAAA1AAAAAUAAAAEAAAA9AAAAAYAAAACAAAAFAEAAAEgAAADAAAAVAEAAAEQAAABAAAAlAEAAAIgAAAOAAAAmgEAAAAgAAACAAAAiAIAAAUgAAABAAAApgIAAAAQAAABAAAArAIAAA==",
      ];
      const load = (dex: string) => {
        const bytes = Java.use("java.nio.ByteBuffer").wrap(Java.use("android.util.Base64").decode(dex, 0));
        return Java.ClassFactory.get(Java.use("dalvik.system.InMemoryDexClassLoader").$new(bytes, null)).use("frooky.test.plugin.Api");
      };
      const { manager, addEventToLog } = setup();
      const later = removableLaterHooks();
      const declare = (method: string, decoder: DecoderChoice) => ({
        ...javaHook("frooky.test.plugin.A*", method),
        params: normalizeInputParams([["int", "value", { decoder }]]),
      });
      const declarations = [declare("open", "constant"), declare("send", { constant: { class: "frooky.test.plugin.Flags" } })];
      const first = load(plugins[0]);
      const hooks = (await resultsOf(await manager.resolveHooks(declarations, undefined, later))).flatMap((found) => found ?? []);
      manager.registerHooks(hooks);
      try {
        const second = load(plugins[1]);
        for (const plugin of [first, second]) {
          plugin.open(1);
          plugin.send(1);
        }

        const named = addEventToLog.mock.calls.map(([event]) => (event as JavaHookEvent).argsIn![0].value);
        expect(named).toEqual(["READ", "FIRST", "WRITE", "SECOND"]);
      } finally {
        manager.unregisterHooks([...hooks, ...later.added.flatMap(([, added]) => added)]);
        await manager.prepareDetach();
      }
    });

    it("drops a call that throws if the hook has a returnFilter", async () => {
      const { manager, addEventToLog } = setup();
      const declaration = {
        ...javaHook("java.lang.Integer", "decode"),
        returns: { ...DEFAULT_DECODER_SETTINGS, returnFilter: { not: { equals: 1 } } },
      };
      const [hooks] = (await resultsOf(await manager.resolveHooks([declaration]))) as JavaHook[][];
      manager.registerHooks(hooks);
      try {
        expect(() => Java.use("java.lang.Integer").decode("frooky-no-number")).toThrow("NumberFormatException");
        expect(addEventToLog).not.toHaveBeenCalled();
        expect(filteredCallCount(hooks[0])).toBe(1);
      } finally {
        manager.unregisterHooks(hooks);
        await manager.prepareDetach();
      }
    });

    it("skips a hook with a returnFilter on a method that returns nothing", async () => {
      const { manager } = setup();
      const declaration = {
        ...javaHook("java.util.Vector", "removeAllElements"),
        returns: { ...DEFAULT_DECODER_SETTINGS, returnFilter: { equals: 1 } },
      };
      const [hooks] = (await resultsOf(await manager.resolveHooks([declaration]))) as JavaHook[][];
      const warnSpy = spyOn(logger, "warn");
      try {
        expect(manager.registerHooks(hooks)).toBe(0);
        expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
          "Failed to hook java.util.Vector.removeAllElements: Error: it has a 'returnFilter', but returns no value",
        ]);
      } finally {
        warnSpy.mockRestore();
        await manager.prepareDetach();
      }
    });

    it("builds no stack trace and checks no callerFilter for a call that the argFilter drops", async () => {
      const built: HookSettings[] = [];
      const recordingStackTrace: PlatformStackTrace = {
        build(settings) {
          built.push(settings);
          throw new FilterMismatchError();
        },
      };
      const manager = createTestHookManager(recordingStackTrace, { addEventToLog: fn() } as unknown as FrookyAgent);
      const declaration: JavaHookDeclaration = {
        ...javaHook("java.lang.Integer", "reverse"),
        // C code would drop the calls of a filter that no caller matches.
        hookSettings: { ...DEFAULT_HOOK_SETTINGS, callerFilter: { not: { startsWith: "com.example." } } },
        params: normalizeInputParams([["int", "value", { argFilter: { equals: 7 } }]]),
      };
      const [hooks] = (await resultsOf(await manager.resolveHooks([declaration]))) as JavaHook[][];
      manager.registerHooks(hooks);
      try {
        Java.use("java.lang.Integer").reverse(1);
        expect(built).toHaveLength(0);
        expect(filteredCallCount(hooks[0])).toBe(1);

        Java.use("java.lang.Integer").reverse(7);
        expect(built).toHaveLength(1);
        expect(filteredCallCount(hooks[0])).toBe(2);
      } finally {
        manager.unregisterHooks(hooks);
        await manager.prepareDetach();
      }
    });

    it("keeps an overload that fails to unhook registered, so the hooks registered on it later record its calls", async () => {
      const { manager, resolve, reverse, calledLimits } = setup();
      const hooks = await resolve(1);
      manager.registerHooks(hooks);
      const retired = (manager as unknown as { retiredReplacements: { revert: () => void } }).retiredReplacements;
      const revert = spyOn(retired, "revert").mockImplementation(() => {
        throw new Error("cannot revert");
      });
      const warnSpy = spyOn(logger, "warn");
      try {
        manager.unregisterHooks(hooks);
        revert.mockRestore();
        expect(hooks[0].method.implementation).not.toBeNull();

        const again = await resolve(2);
        expect(manager.registerHooks(again)).toBe(1);
        expect(reverse(1)).toBe(-2147483648);
        expect(calledLimits).toEqual([2]);
        // no warning that the method is already hooked by someone else
        expect(warnSpy.mock.calls.map((call) => String(call[0]))).toEqual(["Failed to unhook java.lang.Integer.reverse: Error: cannot revert"]);

        manager.unregisterHooks(again);
        expect(again[0].method.implementation).toBeNull();
      } finally {
        revert.mockRestore();
        warnSpy.mockRestore();
        await manager.prepareDetach();
      }
    });

    describe("several hooks on the same overload", () => {
      it("records one event per hook for each call, in registration order", async () => {
        const { manager, resolve, reverse, calledLimits, addEventToLog } = setup();
        // resolved separately, as two configs would, so each holds its own Method wrapper
        const first = await resolve(1);
        const second = await resolve(2);

        try {
          expect(manager.registerHooks(first)).toBe(1);
          expect(manager.registerHooks(second)).toBe(1);
          expect(reverse(1)).toBe(-2147483648);
        } finally {
          manager.unregisterHooks(first);
          manager.unregisterHooks(second);
        }

        expect(calledLimits).toEqual([1, 2]);
        expect(addEventToLog).toHaveBeenCalledTimes(2);
      });

      it("hooks the same overload twice when one resolveHooks() call declares it twice", async () => {
        const { manager, declare, reverse, calledLimits } = setup();
        const [first, second] = (await resultsOf(await manager.resolveHooks([declare(1), declare(2)]))) as JavaHook[][];

        expect(first[0].method.handle).toEqual(second[0].method.handle);
        try {
          manager.registerHooks(first);
          manager.registerHooks(second);
          reverse(1);
        } finally {
          manager.unregisterHooks(first);
          manager.unregisterHooks(second);
        }

        expect(calledLimits).toEqual([1, 2]);
        expect(first[0].method.implementation).toBeNull();
      });

      // hooks A, B and C are told apart by their stack trace limits 1, 2 and 3
      for (const [removed, remaining] of [
        ["A", [2, 3]],
        ["B", [1, 3]],
        ["C", [1, 2]],
      ] as const) {
        it(`keeps recording with the other hooks when hook ${removed} of A, B and C is unregistered`, async () => {
          const { manager, resolve, reverse, calledLimits } = setup();
          const hooks = { A: await resolve(1), B: await resolve(2), C: await resolve(3) };
          manager.registerHooks(hooks.A);
          manager.registerHooks(hooks.B);
          manager.registerHooks(hooks.C);

          try {
            manager.unregisterHooks(hooks[removed]);
            expect(reverse(1)).toBe(-2147483648);
          } finally {
            manager.unregisterHooks([...hooks.A, ...hooks.B, ...hooks.C]);
          }

          expect(calledLimits).toEqual([...remaining]);
          expect(hooks.A[0].method.implementation).toBeNull();
        });
      }

      it("keeps recording with the remaining hook until the last one is unregistered", async () => {
        const { manager, resolve, reverse, calledLimits } = setup();
        const first = await resolve(1);
        const second = await resolve(2);
        const third = await resolve(3);
        manager.registerHooks(first);
        manager.registerHooks(second);
        manager.registerHooks(third);

        manager.unregisterHooks(second);
        reverse(1);
        manager.unregisterHooks(first);
        reverse(1);
        manager.unregisterHooks(third);
        reverse(1);

        expect(calledLimits).toEqual([1, 3, 3]);
        expect(first[0].method.implementation).toBeNull();
      });

      it("hooks the overload again after every hook was unregistered", async () => {
        const { manager, resolve, reverse, calledLimits } = setup();
        const first = await resolve(1);
        const second = await resolve(2);
        manager.registerHooks(first);
        manager.unregisterHooks(first);

        try {
          expect(manager.registerHooks(second)).toBe(1);
          reverse(1);
        } finally {
          manager.unregisterHooks(second);
        }

        expect(calledLimits).toEqual([2]);
      });

      it("ignores unregistering a hook that is not registered", async () => {
        const { manager, resolve, reverse, calledLimits } = setup();
        const first = await resolve(1);
        const second = await resolve(2);
        manager.registerHooks(first);

        try {
          manager.unregisterHooks(second);
          manager.unregisterHooks(second);
          reverse(1);
        } finally {
          manager.unregisterHooks(first);
        }

        expect(calledLimits).toEqual([1]);
      });

      it("records nothing once every hook is unregistered", async () => {
        const { manager, resolve, reverse, calledLimits } = setup();
        const first = await resolve(1);
        const second = await resolve(2);
        manager.registerHooks(first);
        manager.registerHooks(second);

        manager.unregisterHooks(first);
        manager.unregisterHooks(second);
        expect(reverse(1)).toBe(-2147483648);

        expect(calledLimits).toEqual([]);
        expect(first[0].method.implementation).toBeNull();
        expect(second[0].method.implementation).toBeNull();
      });

      it("records with the other hooks when one hook's filter does not match", async () => {
        const { manager, resolve, reverse, calledLimits, addEventToLog } = setup();
        const filtered = await resolve(1, { callerFilter: { equals: "never" } });
        const unfiltered = await resolve(2);

        try {
          manager.registerHooks(filtered);
          manager.registerHooks(unfiltered);
          expect(reverse(1)).toBe(-2147483648);
        } finally {
          manager.unregisterHooks(filtered);
          manager.unregisterHooks(unfiltered);
        }

        expect(calledLimits).toEqual([2]);
        expect(addEventToLog).toHaveBeenCalledTimes(1);
      });

      it("runs the original method once per call", async () => {
        // incrementAndGet() has a side effect on the test's own instance, which shows how often it ran
        const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
        const manager = createTestHookManager(stackTrace, agent);
        const [first, second] = (await resultsOf(
          await manager.resolveHooks([
            javaHook("java.util.concurrent.atomic.AtomicInteger", "incrementAndGet"),
            javaHook("java.util.concurrent.atomic.AtomicInteger", "incrementAndGet"),
          ]),
        )) as JavaHook[][];
        const counter = Java.use("java.util.concurrent.atomic.AtomicInteger").$new(0);

        try {
          manager.registerHooks(first);
          manager.registerHooks(second);
          expect(counter.incrementAndGet()).toBe(1);
        } finally {
          manager.unregisterHooks(first);
          manager.unregisterHooks(second);
        }

        expect(counter.get()).toBe(1);
      });

      it("records the same objectId, the instance's, from every hook", async () => {
        const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
        const manager = createTestHookManager(stackTrace, agent);
        const declare = (): JavaHookDeclaration => javaHook("java.util.concurrent.atomic.AtomicInteger", "incrementAndGet");
        const [first, second] = (await resultsOf(await manager.resolveHooks([declare(), declare()]))) as JavaHook[][];
        const counter = Java.use("java.util.concurrent.atomic.AtomicInteger").$new(0);

        try {
          manager.registerHooks(first);
          manager.registerHooks(second);
          counter.incrementAndGet();
        } finally {
          manager.unregisterHooks(first);
          manager.unregisterHooks(second);
        }

        const events = (agent.addEventToLog as unknown as Mock).mock.calls
          .map((call) => call[0] as JavaHookEvent)
          .filter((event) => event.objectId === formatHashCode(identityHashCode(counter)));
        expect(events).toHaveLength(2);
        expect(events.map((event) => event.methodType)).toEqual(["instance", "instance"]);
      });
    });

    it("records the instance's identity hash code, which stays the same while a content-based hashCode() changes", async () => {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const [hooks] = (await resultsOf(await manager.resolveHooks([javaHook("java.util.BitSet", "set")]))) as JavaHook[][];
      const bits = Java.use("java.util.BitSet").$new();
      const expected = formatHashCode(identityHashCode(bits));

      try {
        manager.registerHooks(hooks);
        bits.set(1);
        bits.set(2);
      } finally {
        manager.unregisterHooks(hooks);
      }

      const events = (agent.addEventToLog as unknown as Mock).mock.calls
        .map((call) => call[0] as JavaHookEvent)
        .filter((event) => event.objectId === expected);
      expect(events).toHaveLength(2);
      expect(formatHashCode(bits.hashCode())).not.toBe(expected);
    });

    it("gives an object with `objectId: true` the objectId of the events about it", async () => {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const or = { ...javaHook("java.util.BitSet", "or"), params: normalizeInputParams([["java.util.BitSet", "other", { objectId: true }]]) };
      const [orHooks, setHooks] = (await resultsOf(await manager.resolveHooks([or, javaHook("java.util.BitSet", "set")]))) as JavaHook[][];
      const bits = Java.use("java.util.BitSet").$new();
      const other = Java.use("java.util.BitSet").$new();

      try {
        manager.registerHooks(orHooks);
        manager.registerHooks(setHooks);
        other.set(1);
        bits.or(other);
      } finally {
        manager.unregisterHooks(orHooks);
        manager.unregisterHooks(setHooks);
      }

      const events = (agent.addEventToLog as unknown as Mock).mock.calls.map((call) => call[0] as JavaHookEvent);
      const orEvent = events.find((event) => event.method === "or" && event.objectId === formatHashCode(identityHashCode(bits)));
      const setEvent = events.find((event) => event.method === "set" && event.objectId === formatHashCode(identityHashCode(other)));
      expect(orEvent?.argsIn).toEqual([{ type: "java.util.BitSet", name: "other", value: "{1}", objectId: setEvent?.objectId }]);
    });

    it("shows an array that the method takes and returns as an Object", async () => {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const [hooks] = (await resultsOf(await manager.resolveHooks([javaHook("java.util.Stack", "push")]))) as JavaHook[][];
      const bytes = Java.array("byte", [0x68, 0x69]) as unknown as Java.Wrapper;
      const stack = Java.use("java.util.Stack").$new();

      try {
        manager.registerHooks(hooks);
        stack.push(Java.cast(bytes.$h, Java.use("java.lang.Object")));
      } finally {
        manager.unregisterHooks(hooks);
      }

      const events = (agent.addEventToLog as unknown as Mock).mock.calls.map((call) => call[0] as JavaHookEvent);
      const event = events.find(({ objectId }) => objectId === formatHashCode(identityHashCode(stack)));
      const shown = [event?.argsIn?.[0], event?.returnValue].map((value) => value?.value);
      expect(shown).toEqual([
        { type: "[B", value: "hi" },
        { type: "[B", value: "hi" },
      ]);
    });

    it("shows the elements that an array of objects has before and after the call, also if it throws", async () => {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const params = normalizeInputParams([["[Ljava.lang.Object;", "target", { direction: "inout" }]], DEFAULT_DECODER_SETTINGS);
      const [hooks] = (await resultsOf(await manager.resolveHooks([{ ...javaHook("java.util.Vector", "toArray"), params }]))) as JavaHook[][];
      const vector = Java.use("java.util.Vector").$new();
      vector.add(Java.use("java.lang.String").$new("a"));
      vector.add(Java.use("java.lang.Integer").$new(7));

      try {
        manager.registerHooks(hooks);
        vector.toArray(Java.array("java.lang.Object", ["x", null, "z"]));
        // Copies the string before it finds that the Integer is none.
        expect(() => vector.toArray(Java.array("java.lang.String", ["x", null, "z"]))).toThrow("ArrayStoreException");
      } finally {
        manager.unregisterHooks(hooks);
      }

      const events = (agent.addEventToLog as unknown as Mock).mock.calls.map((call) => call[0] as JavaHookEvent);
      const ofVector = events.filter(({ objectId }) => objectId === formatHashCode(identityHashCode(vector)));
      const string = (value: string) => ({ type: "java.lang.String", value });
      const before = [string("x"), null, string("z")];
      expect(ofVector.map(({ argsIn, argsOut }) => [argsIn?.[0].value, argsOut?.[0].value])).toEqual([
        [before, [string("a"), { type: "java.lang.Integer", value: 7 }, null]],
        [before, [string("a"), null, string("z")]],
      ]);
    });

    it("records no objectId for a static method", async () => {
      const { manager, reverse, addEventToLog } = setup();
      const [hooks] = (await resultsOf(await manager.resolveHooks([javaHook("java.lang.Integer", "reverse")]))) as JavaHook[][];

      try {
        manager.registerHooks(hooks);
        reverse(1);
      } finally {
        manager.unregisterHooks(hooks);
      }

      const event = addEventToLog.mock.calls[0][0] as JavaHookEvent;
      expect(event.methodType).toBe("static");
      expect(event.objectId).toBeUndefined();
    });
  });

  it("keeps an observer of a method when its last hook is removed", async () => {
    const manager = createTestHookManager(stackTrace, { addEventToLog: fn() } as unknown as FrookyAgent);
    const [hooks] = (await resultsOf(await manager.resolveHooks([javaHook("java.lang.Integer", "reverse")]))) as JavaHook[][];
    const observed: unknown[] = [];
    try {
      manager.observe(hooks[0].method, "reverse", (_instance, [value]) => observed.push(value));
      manager.registerHooks(hooks);
      Java.use("java.lang.Integer").reverse(1);
      manager.unregisterHooks(hooks);
      Java.use("java.lang.Integer").reverse(2);

      expect(observed).toEqual([1, 2]);
    } finally {
      await manager.prepareDetach();
    }
  });

  describe("holdBack()", () => {
    it("runs the wait before the hooks and the original method, and keeps the method hooked without hooks", async () => {
      const order: string[] = [];
      const recordingStackTrace: PlatformStackTrace = {
        build: () => {
          order.push("hook");
          return { java: [], native: [] };
        },
      };
      const manager = createTestHookManager(recordingStackTrace, { addEventToLog: fn() } as unknown as FrookyAgent);
      const [hooks] = (await resultsOf(await manager.resolveHooks([javaHook("java.lang.Integer", "reverse")]))) as JavaHook[][];
      const reverse = (value: number): number => Java.use("java.lang.Integer").reverse(value);
      try {
        manager.registerHooks(hooks);
        manager.holdBack(hooks[0].method, "reverse", () => order.push("wait"));

        expect(reverse(1)).toBe(-2147483648);
        expect(order).toEqual(["wait", "hook"]);

        manager.unregisterHooks(hooks);
        expect(reverse(1)).toBe(-2147483648);
        expect(order).toEqual(["wait", "hook", "wait"]);
      } finally {
        await manager.prepareDetach();
      }
      expect(hooks[0].method.implementation).toBeNull();
    });

    it("returns what removes the wait, which unhooks the method once nothing else is installed on it", async () => {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const [hooks] = (await resultsOf(await manager.resolveHooks([javaHook("java.lang.Integer", "reverse")]))) as JavaHook[][];
      const reverse = (value: number): number => Java.use("java.lang.Integer").reverse(value);
      let waits = 0;
      try {
        manager.registerHooks(hooks);
        const remove = manager.holdBack(hooks[0].method, "reverse", () => waits++);
        reverse(1);
        expect(waits).toBe(1);

        remove();
        reverse(1);
        expect(waits).toBe(1);
        expect(agent.addEventToLog as unknown as Mock).toHaveBeenCalledTimes(2);

        const removeAgain = manager.holdBack(hooks[0].method, "reverse", () => waits++);
        manager.unregisterHooks(hooks);
        expect(hooks[0].method.implementation).not.toBeNull();
        removeAgain();
        expect(hooks[0].method.implementation).toBeNull();
        expect(reverse(1)).toBe(-2147483648);
        expect(waits).toBe(1);
      } finally {
        await manager.prepareDetach();
      }
    });
  });

  describe("prepareDetach()", () => {
    async function setup() {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const [hooks] = await resultsOf(await manager.resolveHooks([javaHook("java.lang.Integer", "reverse")]));
      const reverse = (value: number): number => Java.use("java.lang.Integer").reverse(value);
      return { manager, hooks: hooks as JavaHook[], reverse, addEventToLog: agent.addEventToLog as unknown as Mock };
    }

    it("reverts every hooked method and resolves once their replacements are released", async () => {
      const { manager, hooks, reverse, addEventToLog } = await setup();
      manager.registerHooks(hooks);
      reverse(1);
      expect(addEventToLog).toHaveBeenCalledTimes(1);

      await manager.prepareDetach();

      expect(hooks[0].method.implementation).toBeNull();
      expect(reverse(1)).toBe(-2147483648);
      expect(addEventToLog).toHaveBeenCalledTimes(1);
    });

    it("installs no hook afterwards", async () => {
      const { manager, hooks } = await setup();

      await manager.prepareDetach();

      expect(manager.registerHooks(hooks)).toBe(0);
      expect(hooks[0].method.implementation).toBeNull();
    });
  });

  describe("a method the hooked class inherits", () => {
    // java.util.Stack inherits addElement() from java.util.Vector
    function setup() {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const resolve = async (javaClass: string) =>
        (await resultsOf(await manager.resolveHooks([javaHook(javaClass, "addElement")])))[0] as JavaHook[];
      // Filter to this test's calls in case background threads touch Vector.
      const events = (): JavaHookEvent[] =>
        (agent.addEventToLog as unknown as Mock).mock.calls
          .map(([event]) => event as JavaHookEvent)
          .filter((event) => ["in a stack", "in a vector"].includes(String(event.argsIn?.[0]?.value?.value ?? event.argsIn?.[0]?.value)));
      const stack = Java.use("java.util.Stack").$new();
      const vector = Java.use("java.util.Vector").$new();
      return { manager, resolve, events, stack, vector };
    }

    it("records only the calls on instances of the hooked class, as calls of that class", async () => {
      const { manager, resolve, events, stack, vector } = setup();
      const hooks = await resolve("java.util.Stack");

      try {
        expect(manager.registerHooks(hooks)).toBe(1);
        expect(manager.describeInstalledHook(hooks[0])).toBe("java.util.Stack.addElement (in java.util.Vector)");
        expect(manager.hookTarget(hooks[0], false)).toMatchObject({ javaClass: "java.util.Stack", implementingClass: "java.util.Vector" });
        vector.addElement("in a vector");
        stack.addElement("in a stack");
      } finally {
        manager.unregisterHooks(hooks);
      }

      expect(events()).toHaveLength(1);
      const [event] = events();
      expect(event.javaClass).toBe("java.util.Stack");
      expect(event.method).toBe("addElement");
      expect(event.objectId).toBe(formatHashCode(identityHashCode(stack)));
      const keys = Object.keys(JSON.parse(JSON.stringify(event)));
      const order = [
        "id",
        "timestamp",
        "type",
        "kind",
        "hookFiles",
        "javaClass",
        "method",
        "methodType",
        "objectId",
        "argsIn",
        "argsOut",
        "returnValue",
        "stackTrace",
      ];
      expect(keys).toEqual(order.filter((key) => keys.includes(key)));
      // the call on the Vector
      expect(filteredCallCount(hooks[0])).toBeGreaterThan(0);
      // both ran the original method
      expect(vector.size()).toBe(1);
      expect(stack.size()).toBe(1);
    });

    it("records a call once per hook: for the declaring class and for the class that inherits the method", async () => {
      const { manager, resolve, events, stack, vector } = setup();
      const inherited = await resolve("java.util.Stack");
      const declared = await resolve("java.util.Vector");

      try {
        manager.registerHooks(inherited);
        manager.registerHooks(declared);
        vector.addElement("in a vector");
        stack.addElement("in a stack");
      } finally {
        manager.unregisterHooks(inherited);
        manager.unregisterHooks(declared);
      }

      expect(events().map((event) => [event.javaClass, event.objectClass, event.argsIn![0].value])).toEqual([
        ["java.util.Vector", undefined, { type: "java.lang.String", value: "in a vector" }],
        ["java.util.Stack", undefined, { type: "java.lang.String", value: "in a stack" }],
        ["java.util.Vector", "java.util.Stack", { type: "java.lang.String", value: "in a stack" }],
      ]);
    });

    it("checks the instance without invoking Object methods, so the methods of java.lang.Object can be hooked", async () => {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const declarations = ["hashCode", "toString", "equals"].map((method) => javaHook("java.util.Stack", method));
      const hooks = (await resultsOf(await manager.resolveHooks(declarations))).flatMap((resolved) => resolved as JavaHook[]);
      const stack = Java.use("java.util.Stack").$new();
      const vector = Java.use("java.util.Vector").$new();

      try {
        expect(manager.registerHooks(hooks)).toBe(hooks.length);
        expect(stack.equals(stack)).toBe(true);
        expect(vector.equals(vector)).toBe(true);
        expect(typeof stack.hashCode()).toBe("number");
        expect(vector.toString()).toBe("[]");
      } finally {
        manager.unregisterHooks(hooks);
      }

      const equalsEvents = (agent.addEventToLog as unknown as Mock).mock.calls
        .map(([event]) => event as JavaHookEvent)
        .filter((event) => event.method === "equals" && event.objectId === formatHashCode(identityHashCode(stack)));
      expect(equalsEvents.map((event) => event.javaClass)).toEqual(["java.util.Stack"]);
    });
  });

  describe("a method that returns the object that it was called on", () => {
    // The event of the only call on this object.
    async function eventOf(javaClass: string, method: string, object: Java.Wrapper, ...args: unknown[]) {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const [hooks] = (await resultsOf(await manager.resolveHooks([javaHook(javaClass, method)]))) as JavaHook[][];
      try {
        manager.registerHooks(hooks);
        (object as any)[method](...args);
      } finally {
        manager.unregisterHooks(hooks);
      }
      const objectId = formatHashCode(identityHashCode(object));
      const events = (agent.addEventToLog as unknown as Mock).mock.calls.map(([event]) => event as JavaHookEvent);
      const [event, ...others] = events.filter((event) => event.objectId === objectId);
      expect(others).toEqual([]);
      return JSON.parse(event.toJsonText());
    }

    it("is shown like any other object: by its class and the id of the event, or by what it holds", async () => {
      const editor = Java.use("android.app.ActivityThread").currentApplication().getSharedPreferences("frooky_test", 0).edit();
      const intent = Java.use("android.content.Intent").$new("android.intent.action.VIEW");

      const edited = await eventOf("android.app.SharedPreferencesImpl$EditorImpl", "putString", editor, "token", "abc");
      const changed = await eventOf("android.content.Intent", "setPackage", intent, "com.example");

      expect(edited.returnValue).toEqual({
        type: "android.content.SharedPreferences.Editor",
        value: `android.app.SharedPreferencesImpl.EditorImpl@${edited.objectId}`,
      });
      expect(changed.returnValue.value).toMatchObject({ action: "android.intent.action.VIEW", package: "com.example" });
    });
  });

  describe("a value of another class than the declared one", () => {
    const [OBJECT, SET] = ["java.lang.Object", "java.util.Set"];
    const typed = (type: string, value: unknown) => ({ type, value });
    let Values: Java.Wrapper;
    beforeAll(() => {
      Values = registerTestClass({
        name: `frooky.test.Values${Date.now()}`,
        methods: {
          echo: { returnType: OBJECT, argumentTypes: [OBJECT], implementation: (value: unknown) => value },
          echoSet: { returnType: SET, argumentTypes: [SET], implementation: (value: unknown) => value },
        },
      });
    });

    // The argument and the return value of a call with `value`.
    async function recorded(method: string, value: unknown, declared: Partial<JavaHookDeclaration> = {}, fridaTypes = false): Promise<any[]> {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const [hooks] = await resultsOf(await manager.resolveHooks([{ ...javaHook(Values.$className, method), ...declared }]));
      try {
        manager.registerHooks(hooks!);
        Values.$new()[method](value);
      } finally {
        manager.unregisterHooks(hooks!);
      }
      const [[event]] = (agent.addEventToLog as unknown as Mock).mock.calls as [[JavaHookEvent]];
      const { argsIn, returnValue } = JSON.parse(event.toJsonText(false, fridaTypes));
      return [argsIn[0], returnValue];
    }
    const withSettings = (settings: object): Partial<JavaHookDeclaration> => ({
      params: normalizeInputParams([[OBJECT, "value", settings]], DEFAULT_DECODER_SETTINGS),
      returns: { ...DEFAULT_DECODER_SETTINGS, ...settings },
    });
    const inBoth = (value: object) => [value, value];

    it("has its class as objectClass, and the values in it have their own type", async () => {
      const set = Java.use("java.util.HashSet").$new();
      set.add(Java.use("java.lang.String").$new("a"));

      expect(await recorded("echoSet", set)).toEqual(
        inBoth({ type: SET, objectClass: "java.util.HashSet", value: [typed("java.lang.String", "a")] }),
      );
    });

    it("has no objectClass if its class is the declared one, or if it is null", async () => {
      const object = Java.use(OBJECT).$new();

      expect(await recorded("echo", object)).toEqual(inBoth(typed(OBJECT, `${OBJECT}@${formatHashCode(identityHashCode(object))}`)));
      expect(await recorded("echo", null)).toEqual(inBoth(typed(OBJECT, null)));
    });

    it("has no objectClass if the value is its class and id, but a string of the app that looks like this has one", async () => {
      const item = Java.use("android.view.ViewGroup$LayoutParams").$new(1, 2);
      const id = formatHashCode(identityHashCode(item));

      expect(await recorded("echo", item)).toEqual(inBoth(typed(OBJECT, `android.view.ViewGroup.LayoutParams@${id}`)));
      const text = `android.view.ViewGroup.LayoutParams@${id}`;
      expect(await recorded("echo", text)).toEqual(inBoth({ type: OBJECT, objectClass: "java.lang.String", value: text }));
      expect((await recorded("echo", item, withSettings({ objectId: true })))[0]).toEqual({ ...typed(OBJECT, text), name: "value", objectId: id });
    });

    it("has no objectClass with a decoder of its own, but with one for its type", async () => {
      const item = Java.use("android.view.ViewGroup$LayoutParams").$new(1, 2);
      const decoder = { fields: ["width"] };
      const settingsByType = { "android.view.ViewGroup.LayoutParams": { decoder } };

      expect((await recorded("echo", item, withSettings({ decoder })))[1]).toEqual(typed(OBJECT, { width: 1 }));
      expect(await recorded("echo", item, { settingsByType })).toEqual(
        inBoth({ type: OBJECT, objectClass: "android.view.ViewGroup.LayoutParams", value: { width: 1 } }),
      );
      expect((await recorded("echo", item, { settingsByType }, true))[0].objectClass).toBe("android.view.ViewGroup$LayoutParams");
    });

    it("is the value of `set` with objectClass, and the original one with its own type", async () => {
      const list = Java.use("java.util.ArrayList").$new();
      list.add(Java.use("java.lang.String").$new("a"));
      const item = Java.use("android.view.ViewGroup$LayoutParams").$new(1, 2);
      const set = withSettings({ set: "b" });

      expect((await recorded("echo", list, set))[0]).toEqual({
        type: OBJECT,
        name: "value",
        originalValue: typed("java.util.ArrayList", [typed("java.lang.String", "a")]),
        objectClass: "java.lang.String",
        value: "b",
      });
      const name = "android.view.ViewGroup.LayoutParams";
      expect((await recorded("echo", item, set))[0].originalValue).toEqual(typed(name, `${name}@${formatHashCode(identityHashCode(item))}`));
    });
  });

  describe("a method of an interface whose code is in a private class", () => {
    it("has the classes of the hook file and of the object in the event, and no other one", async () => {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const [hooks] = await resultsOf(await manager.resolveHooks([javaHook("android.content.SharedPreferences$Editor", "putString")]));
      const editor = Java.use("android.app.ActivityThread").currentApplication().getSharedPreferences("frooky_test", 0).edit();
      const objectId = formatHashCode(identityHashCode(editor));
      try {
        manager.registerHooks(hooks!);
        editor.putString("token", "abc");
      } finally {
        manager.unregisterHooks(hooks!);
      }

      const events = (agent.addEventToLog as unknown as Mock).mock.calls.map(([event]) => event as JavaHookEvent);
      const event = events.find((each) => each.objectId === objectId)!;
      const [hooked, ofObject] = ["android.content.SharedPreferences", "android.app.SharedPreferencesImpl"];
      const { id: _, timestamp: _timestamp, ...shown } = JSON.parse(event.toJsonText());
      expect(Object.entries(shown)).toEqual(
        Object.entries({
          type: "call",
          kind: "java",
          javaClass: `${hooked}.Editor`,
          method: "putString",
          methodType: "instance",
          objectId,
          objectClass: `${ofObject}.EditorImpl`,
          argsIn: [
            { type: "java.lang.String", value: "token" },
            { type: "java.lang.String", value: "abc" },
          ],
          returnValue: { type: `${hooked}.Editor`, value: `${ofObject}.EditorImpl@${objectId}` },
        }),
      );
      expect(JSON.parse(event.toJsonText(false, true))).toMatchObject({
        javaClass: `${hooked}$Editor`,
        objectClass: `${ofObject}$EditorImpl`,
      });
    });
  });

  describe("a method that throws", () => {
    it("records the call with its exception instead of a return value, and lets the caller handle the exception", async () => {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const java = ["com.example.Form.submit(Form.java:7)"];
      const manager = createTestHookManager({ build: () => ({ java, native: [] }) }, agent);
      const errorSpy = spyOn(logger, "error");
      const [hooks] = (await resultsOf(await manager.resolveHooks([javaHook("java.lang.Integer", "parseInt")]))) as JavaHook[][];
      const Integer = Java.use("java.lang.Integer");
      let thrown: unknown;

      try {
        manager.registerHooks(hooks);
        expect(Integer.parseInt("42")).toBe(42);
        try {
          Integer.parseInt("frooky-no-number");
        } catch (e) {
          thrown = e;
        }
      } finally {
        manager.unregisterHooks(hooks);
      }
      const errors = errorSpy.mock.calls.length;
      errorSpy.mockRestore();

      expect(String(thrown)).toContain("java.lang.NumberFormatException");
      const events = (agent.addEventToLog as unknown as Mock).mock.calls
        .map(([event]) => JSON.parse(JSON.stringify(event)))
        .filter((event) => ["42", "frooky-no-number"].includes(event.argsIn[0].value));
      // parseInt(String) calls parseInt(String, int), whose inner call is suppressed; after throwing, the next call records again
      const returned = events.filter((event) => event.argsIn[0].value === "42");
      const threw = events.filter((event) => event.argsIn[0].value === "frooky-no-number");
      expect(returned).toHaveLength(1);
      expect(returned[0].argsIn).toHaveLength(1);
      expect(returned[0].returnValue.value).toBe(42);
      expect(returned[0]).not.toHaveProperty("exception");
      expect(threw).toHaveLength(1);
      expect(threw[0].argsIn).toHaveLength(1);
      expect(threw[0].exception).toEqual({ type: "java.lang.NumberFormatException", value: 'For input string: "frooky-no-number"' });
      expect(threw[0]).not.toHaveProperty("returnValue");
      expect(threw[0].javaClass).toBe("java.lang.Integer");
      expect(threw[0].methodType).toBe("static");
      expect([returned[0].stackTrace, threw[0].stackTrace]).toEqual([{ java }, { java }]);
      expect(errors).toBe(0);
    });

    it("records the `out` parameters of the call", async () => {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const params = normalizeInputParams([["[B", "output", { direction: "out" }]], DEFAULT_DECODER_SETTINGS);
      const declaration = { ...javaHook("java.util.zip.Inflater", "inflate"), params };
      const [hooks] = (await resultsOf(await manager.resolveHooks([declaration]))) as JavaHook[][];
      const inflater = Java.use("java.util.zip.Inflater").$new();
      inflater.setInput(Java.array("byte", [0x66, 0x6f, 0x6f]));

      try {
        manager.registerHooks(hooks);
        expect(() => inflater.inflate(Java.array("byte", [0x68, 0x69]))).toThrow("DataFormatException");
      } finally {
        manager.unregisterHooks(hooks);
      }

      const [event] = (agent.addEventToLog as unknown as Mock).mock.calls.map(([recorded]) => recorded as JavaHookEvent);
      expect(event.exception!.type).toBe("java.util.zip.DataFormatException");
      expect(event.argsOut).toEqual([{ type: "[B", name: "output", value: "hi" }]);
    });
  });

  describe("a `suspend` function of Kotlin", () => {
    const OBJECT = "java.lang.Object";
    const FUNCTION_PARAMS = ["java.lang.String", "kotlin.coroutines.Continuation"];
    const SUSPENDED = { type: OBJECT, objectClass: "kotlin.coroutines.intrinsics.CoroutineSingletons", value: "COROUTINE_SUSPENDED" };
    const marker = (): Java.Wrapper => Java.use("kotlin.coroutines.intrinsics.CoroutineSingletons").COROUTINE_SUSPENDED.value;
    let classes = 0;

    // `body` is the code of load(), and `received` has what its continuation gets.
    async function setup(
      body: (user: any, continuation: Java.Wrapper) => any,
      declared: Partial<JavaHookDeclaration>[] = [{}],
      argumentTypes = FUNCTION_PARAMS,
    ) {
      const suffix = `${Date.now()}${classes++}`;
      const received: unknown[] = [];
      const Caller = registerTestClass({
        name: `frooky.test.Caller${suffix}`,
        implements: [Java.use("kotlin.coroutines.Continuation")],
        fields: { label: "int" },
        methods: {
          getContext: { returnType: "kotlin.coroutines.CoroutineContext", argumentTypes: [], implementation: () => null },
          resumeWith: { returnType: "void", argumentTypes: [OBJECT], implementation: () => {} },
          invokeSuspend: {
            returnType: OBJECT,
            argumentTypes: [OBJECT],
            implementation: (result: any) => {
              received.push(result === null ? null : String(result));
              return null;
            },
          },
        },
      });
      const Repository = registerTestClass({
        name: `frooky.test.Repository${suffix}`,
        methods: { load: { returnType: OBJECT, argumentTypes, implementation: body } },
      });
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const resolved = await resultsOf(
        await manager.resolveHooks(declared.map((settings) => ({ ...javaHook(Repository.$className, "load"), ...settings }))),
      );
      const hooks = resolved.map((found) => found!);
      manager.registerHooks(hooks.flat());
      const events = () => (agent.addEventToLog as unknown as Mock).mock.calls.map(([event]) => JSON.parse(JSON.stringify(event)));
      return { manager, hooks, caller: Caller.$new(), repository: Repository.$new(), received, events };
    }

    const returns = (settings: object) => ({ returns: { ...DEFAULT_DECODER_SETTINGS, ...settings } });
    const isMarker = (value: any): boolean => value.equals(marker());

    it("records a call once, with the result that its continuation gets later", async () => {
      const { manager, caller, repository, received, events } = await setup(marker);
      try {
        expect(isMarker(repository.load("alice", caller))).toBe(true);
        expect(events()).toEqual([]);

        caller.invokeSuspend("token of alice");
        caller.invokeSuspend("another result");

        expect(events()).toHaveLength(1);
        expect(events()[0]).toMatchObject({
          argsIn: [{ value: "alice" }, { type: "kotlin.coroutines.Continuation" }],
          returnValue: { type: OBJECT, objectClass: "java.lang.String", value: "token of alice" },
          objectId: formatHashCode(identityHashCode(repository)),
        });
        expect(received).toEqual(["token of alice", "another result"]);
      } finally {
        await manager.prepareDetach();
      }
    });

    it("records a result that comes before the function returns once", async () => {
      const { manager, caller, repository, events } = await setup((_user, continuation) => {
        Java.cast(continuation, Java.use(continuation.$className)).invokeSuspend("early");
        return marker();
      });
      try {
        repository.load("alice", caller);
      } finally {
        await manager.prepareDetach();
      }

      expect(events().map((event) => event.returnValue.value)).toEqual(["early"]);
    });

    it("records a result without a wait right away", async () => {
      const { manager, caller, repository, events } = await setup(() => "cached");
      try {
        repository.load("alice", caller);
        expect(events()).toHaveLength(1);

        caller.invokeSuspend("not of this call");
      } finally {
        await manager.prepareDetach();
      }

      expect(events()).toHaveLength(1);
      expect(events()[0].returnValue.value).toBe("cached");
    });

    it("doesn't record the calls with which the code of Kotlin goes on with an earlier one", async () => {
      const { manager, hooks, caller, repository, events } = await setup(marker);
      try {
        caller.label.value = -0x80000000;
        expect(isMarker(repository.load(null, caller))).toBe(true);
      } finally {
        await manager.prepareDetach();
      }

      expect(events()).toEqual([]);
      expect(filteredCallCount(hooks[0][0])).toBe(0);
    });

    it("records a failure as an exception", async () => {
      const { manager, caller, repository, events } = await setup(marker);
      try {
        repository.load("alice", caller);
        caller.invokeSuspend(Java.use("kotlin.Result$Failure").$new(Java.use("java.io.IOException").$new("no network")));
      } finally {
        await manager.prepareDetach();
      }

      expect(events()).toHaveLength(1);
      expect(events()[0].exception).toEqual({ type: "java.io.IOException", value: "no network" });
      expect(events()[0]).not.toHaveProperty("returnValue");
    });

    it("applies `set` and a returnFilter to the result", async () => {
      const { manager, hooks, caller, repository, received, events } = await setup(marker, [
        returns({ set: "changed" }),
        returns({ returnFilter: { equals: "something else" } }),
      ]);
      try {
        expect(isMarker(repository.load("alice", caller))).toBe(true);
        caller.invokeSuspend("token");
      } finally {
        await manager.prepareDetach();
      }

      expect(received).toEqual(["changed"]);
      expect(events().map((event) => event.returnValue.value)).toEqual(["changed"]);
      expect(hooks.map(([hook]) => filteredCallCount(hook))).toEqual([0, 1]);
    });

    it("reads the `out` parameters when the result is there", async () => {
      const types = ["[Ljava.lang.String;", FUNCTION_PARAMS[1]];
      const params = normalizeInputParams([[types[0], "users", { direction: "out" }], types[1]], DEFAULT_DECODER_SETTINGS);
      const fillUsers = (users: unknown) => {
        Java.use("java.util.Arrays").fill.overload("[Ljava.lang.Object;", OBJECT).call(Java.use("java.util.Arrays"), users, "alice");
        return marker();
      };
      const { manager, caller, repository, events } = await setup(fillUsers, [{ params }], types);
      try {
        repository.load(Java.array("java.lang.String", ["nobody"]), caller);
        caller.invokeSuspend("token");
      } finally {
        await manager.prepareDetach();
      }

      expect(events()[0].argsOut).toEqual([{ type: "java.lang.String[]", name: "users", value: ["alice"] }]);
    });

    it("records a call without its result if its hook is removed first, and the others with it", async () => {
      const { manager, hooks, caller, repository, events } = await setup(marker, [{}, {}]);
      try {
        repository.load("alice", caller);
        manager.unregisterHooks(hooks[0]);
        expect(events().map((event) => event.returnValue)).toEqual([SUSPENDED]);

        caller.invokeSuspend("token");
        expect(events()).toHaveLength(2);
        expect(events()[1].returnValue.value).toBe("token");

        manager.unregisterHooks(hooks[1]);
        expect(caller.invokeSuspend.implementation).toBeNull();
      } finally {
        await manager.prepareDetach();
      }
    });

    it("records the calls that still wait for a result when frooky detaches", async () => {
      const { manager, caller, repository, events } = await setup(marker);
      repository.load("alice", caller);

      await manager.prepareDetach();

      expect(events().map((event) => event.returnValue)).toEqual([SUSPENDED]);
    });
  });

  describe("calls made by hook code", () => {
    function eventsOf(agent: FrookyAgent, method: string, instance?: Java.Wrapper): JavaHookEvent[] {
      const objectId = instance ? formatHashCode(identityHashCode(instance)) : undefined;
      return (agent.addEventToLog as unknown as Mock).mock.calls
        .map((call) => call[0] as JavaHookEvent)
        .filter((event) => event.method === method && (objectId === undefined || event.objectId === objectId));
    }

    it("runs a hooked method that the hook's own code calls without its hooks", async () => {
      const reverse = (value: number): number => Java.use("java.lang.Integer").reverse(value);
      const innerResults: number[] = [];
      // stands in for a decoder or a stack trace that calls the hooked method
      const reentrantStackTrace: PlatformStackTrace = {
        build: () => {
          innerResults.push(reverse(5));
          return { java: [], native: [] };
        },
      };
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(reentrantStackTrace, agent);
      const [hooks] = (await resultsOf(await manager.resolveHooks([javaHook("java.lang.Integer", "reverse")]))) as JavaHook[][];

      try {
        manager.registerHooks(hooks);
        expect(reverse(1)).toBe(-2147483648);
      } finally {
        manager.unregisterHooks(hooks);
      }

      expect(innerResults).toEqual([-1610612736]);
      expect(eventsOf(agent, "reverse")).toHaveLength(1);
    });

    it("counts the call of another hooked method in the hook's own code", async () => {
      const Integer = Java.use("java.lang.Integer");
      const callingStackTrace: PlatformStackTrace = {
        build: () => {
          Integer.bitCount(7);
          return { java: [], native: [] };
        },
      };
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(callingStackTrace, agent);
      const declarations = ["reverse", "bitCount"].map((method) => javaHook("java.lang.Integer", method));
      const [[reverse], [bitCount]] = (await resultsOf(await manager.resolveHooks(declarations))) as JavaHook[][];

      try {
        manager.registerHooks([reverse, bitCount]);
        Integer.reverse(1);
      } finally {
        manager.unregisterHooks([reverse, bitCount]);
      }

      expect([reverse.recordedCalls, reverse.unrecordedCalls, bitCount.unrecordedCalls]).toEqual([undefined, undefined, 1]);
      expect(eventsOf(agent, "bitCount")).toEqual([]);
    });

    it("doesn't count the call of an inherited method on an object of another class", async () => {
      const vector = Java.use("java.util.Vector").$new();
      const callingStackTrace: PlatformStackTrace = {
        build: () => {
          vector.addElement(null);
          return { java: [], native: [] };
        },
      };
      const manager = createTestHookManager(callingStackTrace, { addEventToLog: fn() } as unknown as FrookyAgent);
      const declarations = [javaHook("java.lang.Integer", "reverse"), javaHook("java.util.Stack", "addElement")];
      const [[reverse], [addElement]] = (await resultsOf(await manager.resolveHooks(declarations))) as JavaHook[][];

      try {
        manager.registerHooks([reverse, addElement]);
        Java.use("java.lang.Integer").reverse(1);
      } finally {
        manager.unregisterHooks([reverse, addElement]);
      }

      expect([addElement.unrecordedCalls, filteredCallCount(addElement)]).toEqual([undefined, 1]);
    });

    it("records the hooked methods that the original method calls", async () => {
      const Nested = registerTestClass({
        name: `frooky.test.NestedCalls${Date.now()}`,
        methods: {
          inner: { returnType: "int", argumentTypes: ["int"], implementation: (n: number) => n + 1 },
          outer: {
            returnType: "int",
            argumentTypes: ["int"],
            implementation: function (this: Java.Wrapper, n: number) {
              return this.inner(n) * 2;
            },
          },
        },
      });
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const hooks = (await resultsOf(
        await manager.resolveHooks([javaHook(Nested.$className, "outer"), javaHook(Nested.$className, "inner")]),
      )) as JavaHook[][];
      const nested = Nested.$new();

      try {
        hooks.forEach((h) => manager.registerHooks(h));
        expect(nested.outer(1)).toBe(4);
      } finally {
        manager.unregisterHooks(hooks.flat());
      }

      expect(eventsOf(agent, "outer", nested)).toHaveLength(1);
      expect(eventsOf(agent, "inner", nested)).toHaveLength(1);
    });

    // frida-java-bridge and the decoders call these methods while they handle a hook
    it("hooks ArrayList.add(), StringBuilder.append() and StringBuilder.toString() without recursing", async () => {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const hooks = (await resultsOf(
        await manager.resolveHooks([
          javaHook("java.util.ArrayList", "add"),
          javaHook("java.lang.StringBuilder", "append"),
          javaHook("java.lang.StringBuilder", "toString"),
        ]),
      )) as JavaHook[][];
      const list = Java.use("java.util.ArrayList").$new();
      const builder = Java.use("java.lang.StringBuilder").$new();

      try {
        hooks.forEach((h) => manager.registerHooks(h));
        list.add(Java.use("java.lang.String").$new("item"));
        builder.append("text");
        expect(builder.toString()).toBe("text");
      } finally {
        manager.unregisterHooks(hooks.flat());
      }

      // add(Object) and append(String) call inner overloads on the same instance, which are suppressed
      expect(list.size()).toBe(1);
      expect(eventsOf(agent, "add", list).map((event) => event.argsIn!.length)).toEqual([1]);
      expect(eventsOf(agent, "append", builder).map((event) => event.argsIn![0].type)).toEqual(["java.lang.Object"]);
      expect(eventsOf(agent, "toString", builder)).toHaveLength(1);
    });

    it("suppresses re-entrant overload delegation on Cipher.init and FileOutputStream.$init, but not across declarations", async () => {
      const events: JavaHookEvent[] = [];
      const agent = { addEventToLog: (event: JavaHookEvent) => events.push(event) } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const [cipherHooksA, cipherHooksB, fosHooks] = (await resultsOf(
        await manager.resolveHooks([
          javaHook("javax.crypto.Cipher", "init"),
          javaHook("javax.crypto.Cipher", "init"),
          javaHook("java.io.FileOutputStream", "$init"),
        ]),
      )) as JavaHook[][];

      const Cipher = Java.use("javax.crypto.Cipher");
      const SecretKeySpec = Java.use("javax.crypto.spec.SecretKeySpec");
      const File = Java.use("java.io.File");
      const FileOutputStream = Java.use("java.io.FileOutputStream");
      const cipher = Cipher.getInstance("AES/ECB/PKCS5Padding");
      const key = SecretKeySpec.$new(Java.array("byte", new Array(16).fill(1)), "AES");
      const cacheDir = Java.use("android.app.ActivityThread").currentApplication().getCacheDir();
      const tempFile = File.$new(cacheDir, `frooky-dedup-${Date.now()}.tmp`);

      try {
        manager.registerHooks(cipherHooksA);
        manager.registerHooks(cipherHooksB);
        manager.registerHooks(fosHooks);

        cipher.init(1, key);
        const fos = FileOutputStream.$new(tempFile);
        fos.close();
      } finally {
        manager.unregisterHooks([...cipherHooksA, ...cipherHooksB, ...fosHooks]);
        tempFile.delete();
      }

      const cipherHash = formatHashCode(identityHashCode(cipher));
      const cipherEvents = events.filter((e) => e.javaClass === "javax.crypto.Cipher" && e.objectId === cipherHash);
      expect(cipherEvents.map((e) => e.argsIn!.length)).toEqual([2, 2]);

      const fosEvents = events.filter((e) => e.javaClass === "java.io.FileOutputStream" && String(e.argsIn?.[0]?.value).includes("frooky-dedup-"));
      expect(fosEvents).toHaveLength(1);
      expect(fosEvents[0].argsIn).toHaveLength(1);
      expect(fosHooks.reduce((sum, h) => sum + filteredCallCount(h), 0)).toBeGreaterThanOrEqual(1);
    });

    it("records delegation to another instance, inner overload when outer fails argFilter, sibling methods, and calls after throw", async () => {
      const suffix = Date.now();
      const method = (returnType: string, argumentTypes: string[], implementation: Java.MethodImplementation) => ({
        returnType,
        argumentTypes,
        implementation,
      });
      const Node = registerTestClass({
        name: `frooky.test.OverloadNode${suffix}`,
        methods: {
          compute: [
            method("int", ["int"], function (this: Java.Wrapper, x: number) {
              return this.compute(x, 10);
            }),
            method("int", ["int", "int"], (x: number, bonus: number) => {
              if (x < 0) throw Java.use("java.lang.IllegalArgumentException").$new("negative");
              return x + bonus;
            }),
          ],
          tag: [
            method("java.lang.String", ["java.lang.String"], function (this: Java.Wrapper, label: string) {
              return this.tag(label === "skip" ? "match" : label, 1);
            }),
            method("java.lang.String", ["java.lang.String", "int"], (label: string, n: number) => `${label}:${n}`),
          ],
          forwardTo: method("int", ["java.lang.Object", "int"], function (this: Java.Wrapper, child: Java.Wrapper, x: number) {
            return this.compute(x) + (Java.cast(child, Java.use(`frooky.test.OverloadNode${suffix}`)).compute(x + 1, 20) as number);
          }),
        },
      });
      const events: JavaHookEvent[] = [];
      const agent = { addEventToLog: (event: JavaHookEvent) => events.push(event) } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const [wildcardHooks, filteredTagHooks] = (await resultsOf(
        await manager.resolveHooks([javaHook(Node.$className, "*"), javaHook(Node.$className, "tag")]),
      )) as JavaHook[][];
      for (const hook of filteredTagHooks) {
        hook.params![0].settings = { ...DEFAULT_DECODER_SETTINGS, argFilter: { equals: "match" } };
      }
      const parent = Node.$new();
      const child = Node.$new();

      try {
        manager.registerHooks(wildcardHooks);
        expect(() => parent.compute(-1)).toThrow("IllegalArgumentException");
        expect(parent.forwardTo(child, 5)).toBe(41);
        manager.unregisterHooks(wildcardHooks);

        manager.registerHooks(filteredTagHooks);
        expect(parent.tag("skip")).toBe("match:1");
        manager.unregisterHooks(filteredTagHooks);
      } finally {
        await manager.prepareDetach();
      }

      const parentHash = formatHashCode(identityHashCode(parent));
      const childHash = formatHashCode(identityHashCode(child));
      const summary = events
        .filter((e) => e.objectId === parentHash || e.objectId === childHash)
        .map((e) => [e.objectId === parentHash ? "parent" : "child", e.method, e.argsIn!.length, Boolean(e.exception)]);
      expect(summary).toEqual([
        ["parent", "compute", 1, true],
        ["parent", "compute", 1, false],
        ["child", "compute", 2, false],
        ["parent", "forwardTo", 2, false],
        ["parent", "tag", 2, false],
      ]);
    });

    it("hooks the methods that a stack trace is read with, with a stack trace and a callerFilter", async () => {
      const recorded: JavaHookEvent[] = [];
      const agent = { addEventToLog: (event: JavaHookEvent) => recorded.push(event) } as unknown as FrookyAgent;
      const manager = createTestHookManager(AndroidStackTrace, agent);
      const hookSettings: HookSettings = { ...DEFAULT_HOOK_SETTINGS, javaStackTrace: true, callerFilter: { not: { contains: "matches.nothing" } } };
      const methods: [javaClass: string, method: string][] = [
        ["android.util.Log", "getStackTraceString"],
        ["java.lang.Throwable", "printStackTrace"],
        ["java.lang.Throwable", "getStackTrace"],
        ["java.lang.StackTraceElement", "toString"],
        ["java.io.StringWriter", "write"],
        ["java.lang.StringBuilder", "toString"],
      ];
      const hooks = (await resultsOf(
        await manager.resolveHooks(methods.map(([javaClass, method]) => ({ ...javaHook(javaClass, method), hookSettings }))),
      )) as JavaHook[][];
      const throwable = Java.use("java.lang.Throwable").$new();

      try {
        hooks.forEach((h) => manager.registerHooks(h));
        expect(Java.use("android.util.Log").getStackTraceString(throwable)).toContain("java.lang.Throwable");
      } finally {
        manager.unregisterHooks(hooks.flat());
      }

      // Like sending the events, as unhooked methods are only released once the stacks that can have them are read.
      const stacks = new Map(recorded.map((event) => [event, event.stackTrace?.java]));
      expect([...stacks.values()]).not.toContain(undefined);
      const events = recorded.filter(({ method }) => method === "getStackTraceString");
      expect(events).toHaveLength(1);
    });

    // a new class loader's ClassFactory converts values with types that haven't been used yet
    it("hooks StringBuilder.toString() of a new ClassFactory without recursing", () => {
      const parent = Java.use("java.lang.ClassLoader").getSystemClassLoader();
      const loader = Java.use("dalvik.system.PathClassLoader").$new("", parent);
      const factory = Java.ClassFactory.get(Java.retain(loader));
      const StringBuilder = factory.use("java.lang.StringBuilder");
      const hook: JavaHook = {
        hookedClass: "java.lang.StringBuilder",
        methodName: "toString",
        methodType: "instance",
        method: (StringBuilder.toString as unknown as Java.MethodDispatcher).overload(),
        params: [],
        returns: { type: "java.lang.String", declaringClass: Java.use("java.lang.StringBuilder"), settings: DEFAULT_DECODER_SETTINGS },
        hookSettings: DEFAULT_HOOK_SETTINGS,
        decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
      };
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const builder = StringBuilder.$new("text");

      try {
        manager.registerHooks([hook]);
        expect(builder.toString()).toBe("text");
      } finally {
        manager.unregisterHooks([hook]);
      }

      expect(eventsOf(agent, "toString", builder)).toHaveLength(1);
    });

    it("warns when hooking a method that already has an implementation", async () => {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const [hooks] = (await resultsOf(await manager.resolveHooks([javaHook("java.lang.Long", "toOctalString")]))) as JavaHook[][];
      const method = hooks[0].method;
      const warnSpy = spyOn(logger, "warn");
      method.implementation = () => "existing";

      try {
        expect(manager.registerHooks(hooks)).toBe(1);
        expect(String(Java.use("java.lang.Long").toOctalString(8))).toBe("10");
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(String(warnSpy.mock.calls[0][0])).toContain("java.lang.Long.toOctalString is already hooked");
      } finally {
        warnSpy.mockRestore();
        manager.unregisterHooks(hooks);
      }
    });

    it("decodes Android framework Bundle.putString and calls the getters of Uri.parse()", async () => {
      const events: JavaHookEvent[] = [];
      const agent = { addEventToLog: (event: JavaHookEvent) => events.push(event) } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const declarations: JavaHookDeclaration[] = [
        javaHook("android.os.Bundle", "putString"),
        {
          ...javaHook("android.net.Uri", "parse"),
          params: normalizeInputParams(["java.lang.String"], DEFAULT_DECODER_SETTINGS),
          returns: { ...DEFAULT_DECODER_SETTINGS, decoder: { call: ["get*", "is*"] } },
        },
      ];
      const hooks = (await resultsOf(await manager.resolveHooks(declarations))).flatMap((resolved) => resolved as JavaHook[]);
      const Bundle = Java.use("android.os.Bundle");
      const Uri = Java.use("android.net.Uri");

      try {
        expect(manager.registerHooks(hooks)).toBe(hooks.length);
        Bundle.$new().putString("frooky_unit_user", "alice");
        Uri.parse("https://example.org/frooky-unit");
      } finally {
        manager.unregisterHooks(hooks);
      }

      const bundleEvent = events.find((e) => e.javaClass === "android.os.Bundle" && e.argsIn?.[0]?.value === "frooky_unit_user");
      expect(bundleEvent?.argsIn?.map((arg) => arg.value)).toEqual(["frooky_unit_user", "alice"]);

      const uriEvent = events.find((e) => e.javaClass === "android.net.Uri" && e.argsIn?.[0]?.value === "https://example.org/frooky-unit");
      expect(uriEvent?.returnValue?.value).toMatchObject({ getHost: "example.org", getScheme: "https" });
    });
  });

  describe("the subclasses and implementations of the hooked class", () => {
    const spec = (returnType: string, argumentTypes: string[], implementation: Java.MethodImplementation) => ({
      returnType,
      argumentTypes,
      implementation,
    });
    const setupSubclasses = () => {
      const events: JavaHookEvent[] = [];
      const agent = { addEventToLog: (event: JavaHookEvent) => events.push(event), targetReady: Promise.resolve() } as unknown as FrookyAgent;
      return { events, manager: createTestHookManager(stackTrace, agent) };
    };

    function registerChildTestClass(parentClass: Java.Wrapper, classSpec: Java.ClassSpec): Java.Wrapper {
      const { loader } = Java.classFactory;
      Java.classFactory.cacheDir = `/data/data/${Java.use("android.app.ActivityThread").currentPackageName()}/cache`;
      (Java.classFactory as { loader: Java.Wrapper | null }).loader = parentClass.class.getClassLoader();
      try {
        return Java.registerClass(classSpec);
      } finally {
        (Java.classFactory as { loader: Java.Wrapper | null }).loader = loader;
      }
    }

    it("hooks concrete interface implementations and deduplicates synthetic bridge methods", async () => {
      const certsType = "[Ljava.security.cert.X509Certificate;";
      const CustomTrust = registerTestClass({
        name: `frooky.test.CustomTrustManager${Date.now()}`,
        implements: [Java.use("javax.net.ssl.X509TrustManager")],
        methods: {
          checkClientTrusted: spec("void", [certsType, "java.lang.String"], () => {}),
          checkServerTrusted: spec("void", [certsType, "java.lang.String"], () => {}),
          getAcceptedIssuers: spec(certsType, [], () => Java.array("java.security.cert.X509Certificate", [])),
        },
      });
      const { events, manager } = setupSubclasses();
      // android.net.Uri implements Comparable<Uri> with compareTo(Uri) and a synthetic bridge compareTo(Object).
      const declarations = [javaHook("javax.net.ssl.X509TrustManager", "checkServerTrusted"), javaHook("android.net.Uri", "compareTo")];

      try {
        const resolved = (await resultsOf(await manager.resolveHooks(declarations))).flatMap((h) => h ?? []);
        expect(manager.registerHooks(resolved)).toBe(resolved.length);

        CustomTrust.$new().checkServerTrusted(Java.array("java.security.cert.X509Certificate", []), "RSA");
        const Uri = Java.use("android.net.Uri");
        const uriA = Uri.parse("https://a.example");
        Java.cast(uriA, Java.use("java.lang.Comparable")).compareTo(Uri.parse("https://b.example"));

        const trustEvents = events.filter((e) => e.objectClass === CustomTrust.$className);
        expect(trustEvents).toHaveLength(1);
        expect(trustEvents[0].argsIn?.[1]?.value).toBe("RSA");

        const compareEvents = events.filter((e) => e.method === "compareTo" && e.objectId === formatHashCode(identityHashCode(uriA)));
        expect(compareEvents).toHaveLength(1);
        expect(compareEvents[0].argsIn?.[0]?.type).toBe("android.net.Uri");
      } finally {
        await manager.prepareDetach();
      }
    });

    it("decodes constants from the declared javaClass when hooking concrete implementations", async () => {
      const { events, manager } = setupSubclasses();
      const warnSpy = spyOn(logger, "warn");
      const declarations: JavaHookDeclaration[] = [
        {
          ...javaHook("android.content.pm.PackageManager", "getPackageInfo"),
          params: normalizeInputParams(["java.lang.String", ["int", "flags", { decoder: { bitmask: { names: "GET_META_*" } } }]]),
        },
        {
          ...javaHook("android.database.Cursor", "getType"),
          returns: { ...DEFAULT_DECODER_SETTINGS, decoder: { constant: { names: "FIELD_TYPE_*" } } },
        },
      ];
      const pm = Java.use("android.app.ActivityThread").currentApplication().getPackageManager();
      const packageName = `frooky.test.pkg.${Date.now()}`;
      const cursor = Java.use("android.database.MatrixCursor").$new(Java.array("java.lang.String", ["col"]));
      cursor.addRow(Java.array("java.lang.Object", ["hello"]));
      cursor.moveToFirst();

      try {
        const hooks = (await resultsOf(await manager.resolveHooks(declarations))).flatMap((h) => h ?? []);
        expect(manager.registerHooks(hooks)).toBe(hooks.length);

        for (const flags of [128, 0]) {
          try {
            pm.getPackageInfo(packageName, flags);
          } catch {}
        }
        expect(cursor.getType(0)).toBe(3);

        expect(warnSpy).not.toHaveBeenCalled();
        const pkgEvents = events.filter((e) => e.method === "getPackageInfo" && e.argsIn?.[0]?.value === packageName);
        expect(pkgEvents.map((e) => [e.javaClass, e.objectClass, e.argsIn?.[1]?.value])).toEqual([
          ["android.content.pm.PackageManager", "android.app.ApplicationPackageManager", ["GET_META_DATA"]],
          ["android.content.pm.PackageManager", "android.app.ApplicationPackageManager", []],
        ]);
        const cursorEvents = events.filter((e) => e.method === "getType" && e.objectId === formatHashCode(identityHashCode(cursor)));
        expect(cursorEvents.map((e) => [e.javaClass, e.objectClass, e.returnValue?.value])).toEqual([
          ["android.database.Cursor", "android.database.MatrixCursor", "FIELD_TYPE_STRING"],
        ]);
      } finally {
        cursor.close();
        warnSpy.mockRestore();
        await manager.prepareDetach();
      }
    });

    describe("of a class, an interface and an abstract class", () => {
      // package frooky.test.rule;
      // interface Printable { String print(); }
      // class Top {
      //   public String print() { return "top"; }
      //   private String secret() { return "secret"; }
      //   public String open() { return this.print() + "+" + this.secret(); }
      // }
      // class Mid extends Top implements Printable { }
      // class Low extends Mid { public String print() { return "low"; } }
      // class CallingLow extends Mid { public String print() { return "low+" + super.print(); } }
      // class Car implements Printable { public String print() { return "car"; } }
      // abstract class Shape { abstract String draw(); String move() { return "shape"; } }
      // class Circle extends Shape { String draw() { return "circle"; } String move() { return "circle"; } }
      // class SmallCircle extends Circle { String draw() { return "small"; } }
      // class Square extends Shape { String draw() { return "square"; } }
      // class Client extends WebViewClient { public void onPageFinished(WebView view, String url) { } }
      const dex =
        "ZGV4CjAzOACnbMepZtziluXnzRnbyPTaBQBghFUTLkHACgAAcAAAAHhWNBIAAAAAAAAAACwKAAApAAAAcAAAABEAAAAUAQAABQAAAFgBAAAAAAAAAAAAAB8AAACUAQAACwAAAIwCAADUBgAA7AMAAKQGAACnBgAArwYAALIGAAC2BgAA0AYAAPAGAAAPBwAAJwcAAEIHAABdBwAAdQcAAI0HAACrBwAAxQcAAOUHAAAACAAAGAgAACwIAABACAAAWwgAAGYIAABpCAAAbQgAAHIIAAB6CAAAfwgAAIcIAACNCAAAkggAAJgIAACeCAAArggAALQIAAC7CAAAwwgAAMoIAADRCAAA2QgAAOMIAADoCAAABAAAAAUAAAAGAAAABwAAAAgAAAAJAAAACgAAAAsAAAAMAAAADQAAAA4AAAAPAAAAEAAAABEAAAASAAAAEwAAABUAAAACAAAADgAAAAAAAAADAAAADwAAAJQGAAAVAAAAEAAAAAAAAAAXAAAAEAAAAJwGAAAWAAAAEAAAAJQGAAABAAIAAQAAAAIAAgABAAAAAgAAACEAAAADAAIAAQAAAAMAAAAhAAAABAACAAEAAAAEAAAAGwAAAAQAAAAeAAAABQACAAEAAAAFAAMAHwAAAAYAAgABAAAABgAAACEAAAAHAAIAAQAAAAcAAAAhAAAACAAAACEAAAAJAAIAAQAAAAkAAAAbAAAACQAAAB4AAAAKAAIAAQAAAAoAAAAbAAAACwACAAEAAAALAAAAGwAAAAwAAgABAAAADAAAACAAAAAMAAAAIQAAAAwAAAAiAAAADQACAAEAAAAPAAIAAQAAAA8ABAABAAAADwABABgAAAAPAAAAJgAAAAwAAAAAAAAADQAAAAAAAAAUAAAAAAAAAIoJAAAAAAAACAAAAAAGAAANAAAAAAAAABQAAAAAAAAAoAkAAAAAAAAHAAAAAAAAAAwAAACMBgAAFAAAAAAAAACoCQAAAAAAAAIAAAAAAAAABwAAAAAAAAAUAAAAAAAAALIJAAAAAAAAAwAAAAAAAAANAAAAjAYAABQAAAAAAAAAwAkAAAAAAAAJAAAAAAQAAA0AAAAAAAAAFAAAAAAAAADOCQAAAAAAAAQAAAAAAAAACQAAAAAAAAAUAAAAAAAAAOAJAAAAAAAABQAAAAAAAAABAAAAAAAAABQAAAAAAAAA8gkAAAAAAAAGAAAAAAAAAAcAAAAAAAAAFAAAAAAAAAAACgAAAAAAAAoAAAAAAAAABAAAAAAAAAAUAAAAAAAAAA4KAAAAAAAACwAAAAAAAAAJAAAAAAAAABQAAAAAAAAAHAoAAAAAAAADAAEAAgAAAEwGAAATAAAAIgAPABoBHQBwIBwAEABvEA0AAgAMAW4gHQAQAG4QHgAAAAwAEQAAAAEAAQABAAAATAYAAAQAAABwEAwAAAAOAAIAAQAAAAAAUAYAAAMAAAAaABkAEQAAAAEAAQABAAAAUAYAAAQAAABwEBoAAAAOAAIAAQAAAAAAVAYAAAMAAAAaABoAEQAAAAIAAQAAAAAAWAYAAAMAAAAaABoAEQAAAAEAAQABAAAAXAYAAAQAAABwEA8AAAAOAAEAAQABAAAAYAYAAAQAAABwEAAAAAAOAAMAAwAAAAAAAAAAAAEAAAAOAAAAAgABAAAAAABkBgAAAwAAABoAHAARAAAAAQABAAEAAABkBgAABAAAAHAQDAAAAA4AAQABAAEAAABoBgAABAAAAHAQFgAAAA4AAgABAAAAAABsBgAAAwAAABoAIwARAAAAAQABAAEAAABwBgAABAAAAHAQGgAAAA4AAgABAAAAAAB0BgAAAwAAABoAJAARAAAAAQABAAEAAAB0BgAABAAAAHAQBQAAAA4AAgABAAAAAAB4BgAAAwAAABoAJQARAAAAAQABAAEAAAB4BgAABAAAAHAQDwAAAA4AAwABAAIAAAB8BgAAHQAAACIADwBwEBsAAABuEBgAAgAMAW4gHQAQABoBAABuIB0AEABwEBkAAgAMAW4gHQAQAG4QHgAAAAwAEQAAAAIAAQAAAAAAgAYAAAMAAAAaACcAEQAAAAIAAQAAAAAAhAYAAAMAAAAaACIAEQAAAAEAAQABAAAAiAYAAAQAAABwEBoAAAAOAAsADgAMAA4AEwAOABQADgASAA4AGAAOAAoADgAJAA4AEAAOAA4ADgAWAA4AFwAOAAcADgAFAA4ABgAOAAQADgABAAAACAAAAAEAAAAOAAAAAgAAAAAADgABKwAGPGluaXQ+AAFMAAJMTAAYTGFuZHJvaWQvd2Via2l0L1dlYlZpZXc7AB5MYW5kcm9pZC93ZWJraXQvV2ViVmlld0NsaWVudDsAHUxmcm9va3kvdGVzdC9ydWxlL0NhbGxpbmdMb3c7ABZMZnJvb2t5L3Rlc3QvcnVsZS9DYXI7ABlMZnJvb2t5L3Rlc3QvcnVsZS9DaXJjbGU7ABlMZnJvb2t5L3Rlc3QvcnVsZS9DbGllbnQ7ABZMZnJvb2t5L3Rlc3QvcnVsZS9Mb3c7ABZMZnJvb2t5L3Rlc3QvcnVsZS9NaWQ7ABxMZnJvb2t5L3Rlc3QvcnVsZS9QcmludGFibGU7ABhMZnJvb2t5L3Rlc3QvcnVsZS9TaGFwZTsAHkxmcm9va3kvdGVzdC9ydWxlL1NtYWxsQ2lyY2xlOwAZTGZyb29reS90ZXN0L3J1bGUvU3F1YXJlOwAWTGZyb29reS90ZXN0L3J1bGUvVG9wOwASTGphdmEvbGFuZy9PYmplY3Q7ABJMamF2YS9sYW5nL1N0cmluZzsAGUxqYXZhL2xhbmcvU3RyaW5nQnVpbGRlcjsACVJ1bGUuamF2YQABVgACVkwAA1ZMTAAGYXBwZW5kAANjYXIABmNpcmNsZQAEZHJhdwADbG93AARsb3crAARtb3ZlAA5vblBhZ2VGaW5pc2hlZAAEb3BlbgAFcHJpbnQABnNlY3JldAAFc2hhcGUABXNtYWxsAAZzcXVhcmUACHRvU3RyaW5nAAN0b3AAnwF+fkQ4eyJiYWNrZW5kIjoiZGV4IiwiY29tcGlsYXRpb24tbW9kZSI6InJlbGVhc2UiLCJoYXMtY2hlY2tzdW1zIjpmYWxzZSwibWluLWFwaSI6MjYsInNoYS0xIjoiYTdhZDE4YTcwNDYwYjc5OWQwNDgyZTQ5N2MxMDlhNzViZjdmOTFkZSIsInZlcnNpb24iOiI4LjEwLjktZGV2In0AAAACAhaAgAS0DAMCnAwXAbgLAQGEDAAAAAEOgQgAAAABAAyAgASQCgAAAQEBgIAEpAgCAewHAAABAQOAgATUCAQBvAgAAAECD4CABMAKEIAIAAEAqAoAAAECBYCABJwJBgDsCAEAhAkAAAEBCICABLQJCQHMCQAAAQEKgIAE+AkLAeAJAAABARKAgATwChMA2AoAAAEBFICABKALFQCICwAADAAAAAAAAAABAAAAAAAAAAEAAAApAAAAcAAAAAIAAAARAAAAFAEAAAMAAAAFAAAAWAEAAAUAAAAfAAAAlAEAAAYAAAALAAAAjAIAAAEgAAAWAAAA7AMAAAMgAAAQAAAATAYAAAEQAAADAAAAjAYAAAIgAAApAAAApAYAAAAgAAALAAAAigkAAAAQAAABAAAALAoAAA==";
      const packageName = "frooky.test.rule";
      const shortName = (text: string) => text.replaceAll(`${packageName}.`, "");
      let objects: Record<string, Java.Wrapper>;

      function loadDex(): Java.ClassFactory {
        const bytes = Java.use("java.nio.ByteBuffer").wrap(Java.use("android.util.Base64").decode(dex, 0));
        const { loader } = Java.classFactory;
        return Java.ClassFactory.get(Java.use("dalvik.system.InMemoryDexClassLoader").$new(bytes, loader));
      }

      beforeAll(() => {
        const factory = loadDex();
        const create = (name: string) => [name, factory.use(`${packageName}.${name}`).$new()];
        objects = Object.fromEntries(["Top", "Mid", "Low", "CallingLow", "Car", "Circle", "SmallCircle", "Square"].map(create));
      });

      // The events of each object: the class of the hook file, the class of the object if it is another one, and the returned text.
      async function recordedBy(
        javaClass: string,
        method: string,
        { call = method, includeSubclasses = false } = {},
      ): Promise<Record<string, string[]>> {
        const { events, manager } = setupSubclasses();
        const declaration = { ...javaHook(`${packageName}.${javaClass}`, method), ...(includeSubclasses && { includeSubclasses }) };
        const [hooks] = await resultsOf(await manager.resolveHooks([declaration]));
        try {
          manager.registerHooks(hooks!);
          const recorded: Record<string, string[]> = {};
          for (const [name, object] of Object.entries(objects)) {
            if (!object[call]) continue;
            object[call]();
            const calls = events
              .splice(0)
              .map(({ javaClass, objectClass, returnValue }) =>
                shortName([javaClass, objectClass && `on ${objectClass}`, "=", returnValue?.value].filter(Boolean).join(" ")),
              );
            if (calls.length > 0) recorded[name] = calls;
          }
          return recorded;
        } finally {
          manager.unregisterHooks(hooks!);
        }
      }

      const belowTop = {
        Top: ["Top = top"],
        Mid: ["Top on Mid = top"],
        Low: ["Top on Low = low"],
        CallingLow: ["Top on CallingLow = low+top"],
      };

      it("every call is recorded that runs the code of the named class, its own or the closest one that it inherits", async () => {
        expect(await recordedBy("Top", "print")).toEqual({
          Top: ["Top = top"],
          Mid: ["Top on Mid = top"],
          // The call of `super`.
          CallingLow: ["Top on CallingLow = top"],
        });
        const ofMid = { Mid: ["Mid = top"], CallingLow: ["Mid on CallingLow = top"] };
        expect(await recordedBy("Mid", "print")).toEqual(ofMid);
        expect(await recordedBy("Mid", "*", { call: "print" })).toEqual(ofMid);
        expect(await recordedBy("Low", "print")).toEqual({ Low: ["Low = low"] });
        expect(await recordedBy("CallingLow", "print")).toEqual({ CallingLow: ["CallingLow = low+top"] });
        expect(await recordedBy("Car", "print")).toEqual({ Car: ["Car = car"] });
      });

      it("the calls that the class makes itself are recorded on every object, also of a private method", async () => {
        const secret = (await recordedBy("Top", "secret", { call: "open" })).Mid;
        const print = (await recordedBy("Top", "print", { call: "open" })).Mid;

        expect([secret, print]).toEqual([["Top on Mid = secret"], ["Top on Mid = top"]]);
      });

      it("the versions of the subclasses are hooked too with includeSubclasses, and a call of super isn't recorded again", async () => {
        const included = { includeSubclasses: true };

        expect(await recordedBy("Top", "print", included)).toEqual(belowTop);
        expect(await recordedBy("Top", "pr*", { ...included, call: "print" })).toEqual(belowTop);
        expect(await recordedBy("Mid", "print", included)).toEqual({
          Mid: ["Mid = top"],
          Low: ["Mid on Low = low"],
          CallingLow: ["Mid on CallingLow = low+top"],
        });
        expect(await recordedBy("Low", "print", included)).toEqual({ Low: ["Low = low"] });
      });

      it("the version of a subclass that loads later is hooked too with includeSubclasses, also if another class loader has a class of this name", async () => {
        const { events, manager } = setupSubclasses();
        const later = removableLaterHooks();
        try {
          const declaration = { ...javaHook("android.webkit.WebViewClient", "onPageFinished"), includeSubclasses: true };
          await resultsOf(await manager.resolveHooks([declaration], undefined, later));

          loadDex().use(`${packageName}.Client`).$new().onPageFinished(null, "https://example.org/");

          expect(events.map(({ javaClass, objectClass, argsIn }) => [javaClass, shortName(objectClass!), argsIn![1].value])).toEqual([
            ["android.webkit.WebViewClient", "Client", "https://example.org/"],
          ]);
        } finally {
          await manager.prepareDetach();
        }
      });

      const belowPrintable = {
        Mid: ["Printable on Mid = top"],
        Low: ["Printable on Low = low"],
        CallingLow: ["Printable on CallingLow = low+top"],
        Car: ["Printable on Car = car"],
      };

      it("every implementation of an interface is hooked, also one that the class inherits", async () => {
        expect(await recordedBy("Printable", "print")).toEqual(belowPrintable);
        expect(await recordedBy("Printable", "*", { call: "print" })).toEqual(belowPrintable);
        expect(await recordedBy("Printable", "print", { includeSubclasses: true })).toEqual(belowPrintable);
      });

      it("every class below an abstract one is hooked, for its abstract and its other methods", async () => {
        const drawn = {
          Circle: ["Shape on Circle = circle"],
          SmallCircle: ["Shape on SmallCircle = small"],
          Square: ["Shape on Square = square"],
        };
        const moved = {
          Circle: ["Shape on Circle = circle"],
          SmallCircle: ["Shape on SmallCircle = circle"],
          Square: ["Shape on Square = shape"],
        };

        expect(await recordedBy("Shape", "draw")).toEqual(drawn);
        expect(await recordedBy("Shape", "move")).toEqual(moved);
        expect(await recordedBy("Shape", "*", { call: "draw" })).toEqual(drawn);
        expect(await recordedBy("Shape", "*", { call: "move" })).toEqual(moved);
        expect(await recordedBy("Circle", "draw")).toEqual({ Circle: ["Circle = circle"] });
        expect(await recordedBy("Square", "move")).toEqual({ Square: ["Square = shape"] });
      });

      it("a class pattern hooks each class that it matches, and a call once", async () => {
        expect(await recordedBy("*", "print")).toEqual({
          Top: ["Top = top"],
          Mid: ["Top on Mid = top"],
          Low: ["Low = low"],
          CallingLow: ["CallingLow = low+top"],
          Car: ["Car = car"],
        });
      });

      it("the events of a class pattern name the closest class that it matches", async () => {
        expect(await recordedBy("Print*", "print")).toEqual(belowPrintable);
        expect(await recordedBy("T*p", "print", { includeSubclasses: true })).toEqual(belowTop);
        // Printable, Mid and CallingLow.
        expect(await recordedBy("*i*", "print", { includeSubclasses: true })).toEqual({
          Mid: ["Mid = top"],
          Low: ["Mid on Low = low"],
          CallingLow: ["CallingLow = low+top"],
          Car: belowPrintable.Car,
        });
      });

      it("a hook on an interface and one on its implementation each record the call", async () => {
        const { events, manager } = setupSubclasses();
        const declarations = ["Printable", "Car"].map((name) => javaHook(`${packageName}.${name}`, "print"));
        const hooks = (await resultsOf(await manager.resolveHooks(declarations))).map((resolved) => resolved!);
        try {
          for (const each of hooks) manager.registerHooks(each);
          objects.Car.print();

          expect(events.map(({ javaClass }) => shortName(javaClass)).sort()).toEqual(["Car", "Printable"]);
        } finally {
          manager.unregisterHooks(hooks.flat());
        }
      });

      it("the class that has the code tells the hooks of an interface apart, in their records and in the log, and isn't in the events", async () => {
        const { events, manager } = setupSubclasses();
        const [hooks] = await resultsOf(await manager.resolveHooks([javaHook(`${packageName}.Printable`, "print")]));
        const classes = ["CallingLow", "Car", "Low", "Top"];
        try {
          manager.registerHooks(hooks!);
          for (const object of Object.values(objects)) object.print?.();

          const records = hooks!.map((hook) => manager.hookTarget(hook, false) as JavaHookTarget);
          const named = records.map(({ javaClass, implementingClass }) => shortName(`${javaClass} ${implementingClass}`));
          expect(named.sort()).toEqual(classes.map((name) => `Printable ${name}`));
          const logged = hooks!.map((hook) => shortName(manager.describeInstalledHook(hook)!));
          expect(logged.sort()).toEqual(classes.map((name) => `Printable.print (in ${name})`));
          expect(events.length).toBeGreaterThan(0);
          const fields = new Set(events.flatMap((event) => Object.keys(JSON.parse(event.toJsonText(true)))));
          expect([...fields].filter((field) => field.endsWith("Class"))).toEqual(["javaClass", "objectClass"]);
        } finally {
          manager.unregisterHooks(hooks!);
        }
      });
    });

    it("are hooked for an abstract method", async () => {
      const { events, manager } = setupSubclasses();
      try {
        const [hooks] = await resultsOf(await manager.resolveHooks([javaHook("android.net.Uri", "getHost")]));
        manager.registerHooks(hooks!);

        const uri = Java.use("android.net.Uri").parse("https://sub.example.org/path");
        expect(uri.getHost()).toBe("sub.example.org");

        const own = events.filter(({ objectId }) => objectId === formatHashCode(identityHashCode(uri)));
        expect(own.map(({ returnValue }) => returnValue?.value)).toEqual(["sub.example.org"]);
        expect(own[0].javaClass).toBe("android.net.Uri");
        expect(own[0].objectClass).toContain("android.net.Uri$");
      } finally {
        await manager.prepareDetach();
      }
    });

    it("records every overload that an object of the class has, also inherited ones, but none of the calls on other classes", async () => {
      const suffix = Date.now();
      const text = "java.lang.String";
      const BaseStore = registerTestClass({
        name: `frooky.test.BaseStore${suffix}`,
        methods: {
          save: [
            spec(text, [text, text], function (this: Java.Wrapper, key: string, value: string) {
              return `base:${key}=${value}`;
            }),
            spec(text, ["boolean"], () => "base:boolean"),
          ],
        },
      });
      const store = (name: string, save: Java.MethodSpec | Java.MethodSpec[]) =>
        registerChildTestClass(BaseStore, { name: `frooky.test.${name}${suffix}`, superClass: BaseStore, methods: { save } });
      const SecureStore = store("SecureStore", [
        spec(text, [text], (value: string) => `secure:${value}`),
        spec(text, ["boolean"], function (this: Java.Wrapper, flag: boolean) {
          return `secure+${this.$super.save(flag)}`;
        }),
      ]);
      const NumberStore = store(
        "NumberStore",
        spec(text, ["int"], (value: number) => `number:${value}`),
      );
      const { events, manager } = setupSubclasses();
      const [secure, numbers] = [SecureStore.$new(), NumberStore.$new()];
      const saveIn = (object: Java.Wrapper, declaredIn: Java.Wrapper, types: string[], ...args: unknown[]) =>
        declaredIn.save.overload(...types).call(object, ...args);

      try {
        const [hooks] = (await resultsOf(await manager.resolveHooks([javaHook(SecureStore.$className, "save")]))) as JavaHook[][];
        expect(manager.registerHooks(hooks)).toBe(3);

        expect(saveIn(secure, SecureStore, [text], "text")).toBe("secure:text");
        expect(saveIn(secure, BaseStore, [text, text], "key", "value")).toBe("base:key=value");
        expect(saveIn(secure, SecureStore, ["boolean"], true)).toBe("secure+base:boolean");
        expect(saveIn(numbers, BaseStore, [text, text], "key", "value")).toBe("base:key=value");
        expect(saveIn(numbers, BaseStore, ["boolean"], true)).toBe("base:boolean");
        expect(saveIn(numbers, NumberStore, ["int"], 5)).toBe("number:5");

        const [secureClass, baseClass] = [SecureStore.$className, BaseStore.$className];
        expect(events.map((event) => [event.javaClass, event.objectClass, event.argsIn!.map(({ value }) => value)])).toEqual([
          [secureClass, undefined, ["text"]],
          [secureClass, undefined, ["key", "value"]],
          [secureClass, undefined, [true]],
        ]);
        expect(holders(hooks).sort()).toEqual([secureClass, secureClass, baseClass].sort());
        expect(hooks.map(filteredCallCount).reduce((a, b) => a + b)).toBe(1);
      } finally {
        await manager.prepareDetach();
      }
    });

    it("are hooked with a name that has a hash of Kotlin in the code of the app", async () => {
      const text = "java.lang.String";
      const suffix = Date.now();
      const name = "login-a1B2c3D";
      const Base = registerTestClass({
        name: `frooky.test.KotlinBase${suffix}`,
        methods: { [name]: [spec(text, [text], (id: string) => `base:${id}`)] },
      });
      const Child = registerChildTestClass(Base, {
        name: `frooky.test.KotlinChild${suffix}`,
        superClass: Base,
        methods: { [name]: [spec(text, [text], (id: string) => `child:${id}`)] },
      });
      const { events, manager } = setupSubclasses();
      try {
        const declaration = { ...javaHook(Base.$className, "login"), includeSubclasses: true };
        const [hooks] = await resultsOf(await manager.resolveHooks([declaration]));
        manager.registerHooks(hooks!);

        for (const type of [Base, Child]) type.$new()[name]("user-42");

        expect(events.map(({ objectClass, method, returnValue }) => [objectClass, method, returnValue!.value])).toEqual([
          [undefined, name, "base:user-42"],
          [Child.$className, name, "child:user-42"],
        ]);
      } finally {
        await manager.prepareDetach();
      }
    });

    it("warns once about a declaration with many hooks, with their number", async () => {
      const { manager } = setupSubclasses();
      const warnSpy = spyOn(logger, "warn");
      try {
        const [listed, few] = await resultsOf(
          await manager.resolveHooks([javaHook("java.util.Iterator", "next"), javaHook("java.util.AbstractList", "get")], "hooks.yaml"),
        );

        expect(listed!.length).toBeGreaterThan(100);
        expect(few!.length).toBeLessThan(100);
        expect(warnSpy.mock.calls.map(([message]) => String(message))).toEqual([
          `'java.util.Iterator.next' hooks ${listed!.length} methods, ${listed!.length} of them in subclasses or implementations. That many can slow the app down: to hook only the classes of the app, name its package, e.g. 'javaClass: com.example.**' (hooks.yaml)`,
        ]);
      } finally {
        warnSpy.mockRestore();
        await manager.prepareDetach();
      }
    });

    it("are looked for without recording the calls that this makes", async () => {
      const recorded: string[] = [];
      const testThread = Process.getCurrentThreadId();
      const agent = {
        addEventToLog: ({ method }: JavaHookEvent) => Process.getCurrentThreadId() === testThread && recorded.push(method),
      } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const methods = ["getInterfaces", "getSuperclass", "getClassLoader", "isInstance"];
      try {
        const hooks = await resultsOf(await manager.resolveHooks(methods.map((method) => javaHook("java.lang.Class", method))));
        for (const each of hooks) manager.registerHooks(each!);
        Java.use("java.lang.Runnable").class.getInterfaces();
        expect(recorded.splice(0)).toEqual(["getInterfaces"]);

        const [found] = await resultsOf(await manager.resolveHooks([javaHook("android.text.method.BaseKeyListener", "getInputType")]));
        expect(holders(found)).toContain("android.text.method.TextKeyListener");
        expect(recorded).toEqual([]);
      } finally {
        await manager.prepareDetach();
      }
    });

    it("are hooked at targetReady, and the overloads that the class has code for at once", async () => {
      const base = "java.util.TimeZone";
      const sixInts = Array(6).fill("int");
      const Zone = registerTestClass({
        name: `frooky.test.Zone${Date.now()}`,
        superClass: Java.use(base),
        methods: {
          getOffset: spec("int", sixInts, () => 7),
          getRawOffset: spec("int", [], () => 5),
          inDaylightTime: spec("boolean", ["java.util.Date"], () => false),
        },
      });
      let markReady: () => void = () => {};
      const events: JavaHookEvent[] = [];
      const agent = {
        addEventToLog: (event: JavaHookEvent) => events.push(event),
        targetReady: new Promise<void>((resolve) => (markReady = resolve)),
      } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const later = removableLaterHooks();
      const zone = Zone.$new();
      const recordedCalls = () => {
        events.length = 0;
        const { getOffset } = Java.use(base);
        expect(getOffset.overload("long").call(zone, 0)).toBe(5);
        expect(getOffset.overload(...sixInts).call(zone, 1, 2020, 0, 1, 1, 0)).toBe(7);
        return events.map(({ javaClass, returnValue }) => [javaClass, returnValue?.value]);
      };
      try {
        const [resolution] = await manager.resolveHooks([javaHook(base, "getOffset")], undefined, later);
        const pending = Promise.resolve(resolution);
        expect(await isPending(pending)).toBe(true);
        expect(later.added.map(([index, hooks]) => [index, holders(hooks)])).toEqual([[0, [base]]]);
        expect(recordedCalls()).toEqual([[base, 5]]);

        markReady();
        expect(holders(await eventually(pending))).toContain(Zone.$className);
        expect(recordedCalls()).toEqual([
          [base, 5],
          [base, 7],
        ]);
      } finally {
        await manager.prepareDetach();
      }
    });

    it("are waited for if an interface has no implementation yet", async () => {
      const listener = "java.util.prefs.NodeChangeListener";
      const { events, manager } = setupSubclasses();
      try {
        const [resolution] = await manager.resolveHooks([javaHook(listener, "childAdded")], undefined, removableLaterHooks());
        const { waitsFor, waiting } = await waitingOf(resolution);
        expect(waitsFor).toBe(`An implementation of '${listener}.childAdded'`);

        const method = spec("void", ["java.util.prefs.NodeChangeEvent"], () => {});
        const Listener = registerTestClass({
          name: `frooky.test.Listener${Date.now()}`,
          implements: [Java.use(listener)],
          methods: { childAdded: method, childRemoved: method },
        });
        expect(holders(await waiting)).toEqual([Listener.$className]);
        Listener.$new().childAdded(null);
        expect(events.map(({ javaClass, objectClass }) => [javaClass, objectClass])).toEqual([[listener, Listener.$className]]);
      } finally {
        await manager.prepareDetach();
      }
    });

    it("are initialized by the app and not by the hook", async () => {
      // public class LateListener implements PreferenceChangeListener {
      //     static { System.setProperty("frooky.initialized", "true"); }
      //     public void preferenceChange(PreferenceChangeEvent event) {}
      // }
      const dex =
        "ZGV4CjAzNQDEu0bQwxLMLxaBI+KKKuF05R8Uc4rIoUEYBAAAcAAAAHhWNBIAAAAAAAAAAHgDAAARAAAAcAAAAAcAAAC0AAAAAwAAANAAAAAAAAAAAAAAAAUAAAD0AAAAAQAAABwBAADcAgAAPAEAAKYBAACwAQAAuAEAAL0BAADQAQAA7AEAAAACAAAUAgAAKAIAAFECAAB9AgAAgAIAAIQCAACYAgAAqgIAALcCAAC9AgAABAAAAAUAAAAGAAAABwAAAAgAAAAJAAAACgAAAAIAAAACAAAAmAEAAAoAAAAGAAAAAAAAAAsAAAAGAAAAoAEAAAAAAQAAAAAAAAABAAEAAAAAAAIADQAAAAEAAQABAAAAAwAAAA4AAAAAAAAAAQAAAAEAAACQAQAAAwAAAAAAAABeAwAAAAAAAAIAAAACAAAAhgEAAAgAAAAaAAwAGgEPAHEgBAAQAA4AAQABAAEAAACKAQAABAAAAHAQAwAAAA4AAgACAAAAAAAAAAAAAQAAAA4ABAAOAAMADgAAAAEAAAAFAAAAAgAAAAIAAgABAAAABAAIPGNsaW5pdD4ABjxpbml0PgADTExMABFMYXRlTGlzdGVuZXIuamF2YQAaTGZyb29reS90ZXN0L0xhdGVMaXN0ZW5lcjsAEkxqYXZhL2xhbmcvT2JqZWN0OwASTGphdmEvbGFuZy9TdHJpbmc7ABJMamF2YS9sYW5nL1N5c3RlbTsAJ0xqYXZhL3V0aWwvcHJlZnMvUHJlZmVyZW5jZUNoYW5nZUV2ZW50OwAqTGphdmEvdXRpbC9wcmVmcy9QcmVmZXJlbmNlQ2hhbmdlTGlzdGVuZXI7AAFWAAJWTAASZnJvb2t5LmluaXRpYWxpemVkABBwcmVmZXJlbmNlQ2hhbmdlAAtzZXRQcm9wZXJ0eQAEdHJ1ZQCeAX5+RDh7ImJhY2tlbmQiOiJkZXgiLCJjb21waWxhdGlvbi1tb2RlIjoicmVsZWFzZSIsImhhcy1jaGVja3N1bXMiOmZhbHNlLCJtaW4tYXBpIjoxLCJzaGEtMSI6ImE3YWQxOGE3MDQ2MGI3OTlkMDQ4MmU0OTdjMTA5YTc1YmY3ZjkxZGUiLCJ2ZXJzaW9uIjoiOC4xMC45LWRldiJ9AAAAAgEAiIAEvAIBgYAE3AICAfQCAAAAAAAADQAAAAAAAAABAAAAAAAAAAEAAAARAAAAcAAAAAIAAAAHAAAAtAAAAAMAAAADAAAA0AAAAAUAAAAFAAAA9AAAAAYAAAABAAAAHAEAAAEgAAADAAAAPAEAAAMgAAACAAAAhgEAAAEQAAADAAAAkAEAAAIgAAARAAAApgEAAAAgAAABAAAAXgMAAAMQAAABAAAAdAMAAAAQAAABAAAAeAMAAA==";
      const [listener, className] = ["java.util.prefs.PreferenceChangeListener", "frooky.test.LateListener"];
      const System = Java.use("java.lang.System");
      const isInitialized = () => System.getProperty("frooky.initialized") === "true";
      System.clearProperty("frooky.initialized");
      const dexBytes = Java.use("java.nio.ByteBuffer").wrap(Java.use("android.util.Base64").decode(dex, 0));
      // Android only lists class loaders that have loaded a class.
      const listenerClass = Java.use("dalvik.system.InMemoryDexClassLoader").$new(dexBytes, null).loadClass(className);
      const { events, manager } = setupSubclasses();
      try {
        const [hooks] = await resultsOf(await manager.resolveHooks([javaHook(listener, "preferenceChange")]));
        manager.registerHooks(hooks!);
        expect(holders(hooks)).toEqual([className]);
        expect(isInitialized()).toBe(false);

        const object = listenerClass.getDeclaredConstructor([]).newInstance([]);
        expect(isInitialized()).toBe(true);
        Java.cast(object, Java.use(listener)).preferenceChange(null);
        expect(events.map(({ javaClass, objectClass }) => [javaClass, objectClass])).toEqual([[listener, className]]);
      } finally {
        await manager.prepareDetach();
      }
    });

    it("are hooked once per inherited method for a class pattern, whose events name the class of the object", async () => {
      const suffix = Date.now();
      const text = "java.lang.String";
      const Base = registerTestClass({
        name: `frooky.base.Store${suffix}`,
        methods: { load: spec(text, [text], (key: string) => `base:${key}`) },
      });
      const child = (name: string, methods: Record<string, Java.MethodSpec>, superClass = Base) =>
        registerChildTestClass(superClass, { name, superClass, methods });
      const [First, Second] = ["First", "Second"].map((name) => child(`frooky.app${suffix}.${name}`, { own: spec("int", [], () => 1) }));
      const Own = child(`frooky.app${suffix}.Own`, { load: spec(text, [text], (key: string) => `own:${key}`) });
      const Outside = child(`frooky.other${suffix}.OfFirst`, { own: spec("int", [], () => 2) }, First);
      const Unrelated = child(`frooky.other${suffix}.OfBase`, { own: spec("int", [], () => 3) });
      const { events, manager } = setupSubclasses();
      const pattern = `frooky.app${suffix}.**`;
      try {
        const hooks: JavaHook[] = [];
        const later = removableLaterHooks();
        const [first] = await resultsOf(await manager.resolveHooks([javaHook(pattern, "load")], undefined, later));
        hooks.push(...first!, ...later.added.flatMap(([, added]) => added));
        manager.registerHooks(hooks);
        for (const [i, type] of [First, Second, Own, Outside, Unrelated, Base].entries()) Base.load.call(type.$new(), `${i}`);

        expect(holders(hooks).sort()).toEqual([Own.$className, Base.$className].sort());
        expect(events.map((event) => [event.javaClass, event.objectClass, event.returnValue?.value])).toEqual([
          [First.$className, undefined, "base:0"],
          [Second.$className, undefined, "base:1"],
          [Own.$className, undefined, "own:2"],
          [First.$className, Outside.$className, "base:3"],
        ]);
      } finally {
        await manager.prepareDetach();
      }
    });

    it("hooks subtypes loaded dynamically via DexClassLoader and InMemoryDexClassLoader, and reloads cleanly", async () => {
      const { events, manager } = setupSubclasses();
      const laterVerifier = removableLaterHooks();

      const Base64 = Java.use("android.util.Base64");
      const ByteBuffer = Java.use("java.nio.ByteBuffer");
      const DexClassLoader = Java.use("dalvik.system.DexClassLoader");
      const InMemoryDexClassLoader = Java.use("dalvik.system.InMemoryDexClassLoader");
      const File = Java.use("java.io.File");
      const FileOutputStream = Java.use("java.io.FileOutputStream");
      const HostnameVerifier = Java.use("javax.net.ssl.HostnameVerifier");
      const cacheDir = Java.use("android.app.ActivityThread").currentApplication().getCacheDir();
      const diskDexFile = File.$new(cacheDir, `frooky-disk-verifier-${Date.now()}.dex`);

      try {
        const [initialVerifier] = await resultsOf(
          await manager.resolveHooks([javaHook("javax.net.ssl.HostnameVerifier", "verify")], undefined, laterVerifier),
        );
        if (initialVerifier) manager.registerHooks(initialVerifier);

        // 1. Pure-bytecode HostnameVerifier implementation loaded from disk via DexClassLoader (read-only for Android 14+).
        const diskDexB64 =
          "ZGV4CjAzNQDeWbMLkV51j+eS4Dyh/+JYjTlySiVyYqd0AgAAcAAAAHhWNBIAAAAAAAAAAOwBAAAKAAAAcAAAAAcAAACYAAAAAgAAALQAAAAAAAAAAAAAAAMAAADMAAAAAQAAAOQAAABwAQAABAEAAEABAABIAQAAZAEAAHgBAACMAQAArgEAAMoBAADNAQAA0AEAANUBAAABAAAAAgAAAAMAAAAEAAAABQAAAAYAAAAHAAAABgAAAAUAAAAAAAAACAAAAAYAAAAEAQAAAAAAAAAAAAAAAAEACQAAAAEAAAAAAAAAAAAAAAEAAAABAAAADAEAAP////8AAAAA3QEAAAAAAAACAAAAAgAEAAEAAAADAAAAAQABAAEAAAAAAAAABAAAAHAQAgAAAA4ABAADAAAAAAAAAAAAAgAAABIADwAGPGluaXQ+ABpMZnJvb2t5L3Rlc3QvRGlza1ZlcmlmaWVyOwASTGphdmEvbGFuZy9PYmplY3Q7ABJMamF2YS9sYW5nL1N0cmluZzsAIExqYXZheC9uZXQvc3NsL0hvc3RuYW1lVmVyaWZpZXI7ABpMamF2YXgvbmV0L3NzbC9TU0xTZXNzaW9uOwABVgABWgADWkxMAAZ2ZXJpZnkAAAABAQCBgASUAgEBrAIACwAAAAAAAAABAAAAAAAAAAEAAAAKAAAAcAAAAAIAAAAHAAAAmAAAAAMAAAACAAAAtAAAAAUAAAADAAAAzAAAAAYAAAABAAAA5AAAAAEQAAACAAAABAEAAAEgAAACAAAAFAEAAAIgAAAKAAAAQAEAAAAgAAABAAAA3QEAAAAQAAABAAAA7AEAAA==";
        const fos = FileOutputStream.$new(diskDexFile);
        fos.write(Base64.decode(diskDexB64, 0));
        fos.close();
        diskDexFile.setWritable(false);

        const diskLoader = DexClassLoader.$new(
          diskDexFile.getAbsolutePath(),
          cacheDir.getAbsolutePath(),
          null,
          HostnameVerifier.class.getClassLoader(),
        );
        const diskClass = diskLoader.loadClass("frooky.test.DiskVerifier");
        const diskVerifier = Java.cast(diskClass.getDeclaredConstructor([]).newInstance([]), HostnameVerifier);
        expect(diskVerifier.verify("disk.owasp.org", null)).toBe(false);

        // 2. Pure-bytecode HostnameVerifier implementation loaded via InMemoryDexClassLoader after resolveHooks.
        const inMemoryDexB64 =
          "ZGV4CjAzNQDgWG/v4lARVr8UaVUmO+96pctMK0QdGj94AgAAcAAAAHhWNBIAAAAAAAAAAPABAAAKAAAAcAAAAAcAAACYAAAAAgAAALQAAAAAAAAAAAAAAAMAAADMAAAAAQAAAOQAAAB0AQAABAEAAEABAABIAQAAaAEAAHwBAACQAQAAsgEAAM4BAADRAQAA1AEAANkBAAABAAAAAgAAAAMAAAAEAAAABQAAAAYAAAAHAAAABgAAAAUAAAAAAAAACAAAAAYAAAAEAQAAAAAAAAAAAAAAAAEACQAAAAEAAAAAAAAAAAAAAAEAAAABAAAADAEAAP////8AAAAA4QEAAAAAAAACAAAAAgAEAAEAAAADAAAAAQABAAEAAAAAAAAABAAAAHAQAgAAAA4ABAADAAAAAAAAAAAAAgAAABIQDwAGPGluaXQ+AB5MZnJvb2t5L3Rlc3QvSW5NZW1vcnlWZXJpZmllcjsAEkxqYXZhL2xhbmcvT2JqZWN0OwASTGphdmEvbGFuZy9TdHJpbmc7ACBMamF2YXgvbmV0L3NzbC9Ib3N0bmFtZVZlcmlmaWVyOwAaTGphdmF4L25ldC9zc2wvU1NMU2Vzc2lvbjsAAVYAAVoAA1pMTAAGdmVyaWZ5AAAAAQEAgYAElAIBAawCAAsAAAAAAAAAAQAAAAAAAAABAAAACgAAAHAAAAACAAAABwAAAJgAAAADAAAAAgAAALQAAAAFAAAAAwAAAMwAAAAGAAAAAQAAAOQAAAABEAAAAgAAAAQBAAABIAAAAgAAABQBAAACIAAACgAAAEABAAAAIAAAAQAAAOEBAAAAEAAAAQAAAPABAAA=";
        const dexBytes = Base64.decode(inMemoryDexB64, 0);
        const inMemoryLoader = InMemoryDexClassLoader.$new(ByteBuffer.wrap(dexBytes), HostnameVerifier.class.getClassLoader());
        const inMemClass = inMemoryLoader.loadClass("frooky.test.InMemoryVerifier");
        const inMemVerifier = Java.cast(inMemClass.getDeclaredConstructor([]).newInstance([]), HostnameVerifier);
        expect(inMemVerifier.verify("mas.owasp.org", null)).toBe(true);

        const verifyEvents = events
          .filter((e) => e.objectClass === "frooky.test.DiskVerifier" || e.objectClass === "frooky.test.InMemoryVerifier")
          .map((e) => [e.objectClass, e.argsIn?.[0]?.value, e.returnValue?.value]);
        expect(verifyEvents).toEqual([
          ["frooky.test.DiskVerifier", "disk.owasp.org", false],
          ["frooky.test.InMemoryVerifier", "mas.owasp.org", true],
        ]);

        // Unregistering all hooks stops recording on both dynamically loaded classes.
        laterVerifier.remove();
        manager.unregisterHooks([...(initialVerifier ?? []), ...laterVerifier.added.flatMap(([, h]) => h)]);
        events.length = 0;
        expect(diskVerifier.verify("after-disk.owasp.org", null)).toBe(false);
        expect(inMemVerifier.verify("after-mem.owasp.org", null)).toBe(true);
        expect(events).toHaveLength(0);
      } finally {
        diskDexFile.setWritable(true);
        diskDexFile.delete();
        await manager.prepareDetach();
      }
    });
  });
});
