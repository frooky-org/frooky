import ObjC from "frida-objc-bridge";
import type { AgentContext } from "../../../shared/hook/agentContext";
import { DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS, DEFAULT_BASE_DECODER_SETTINGS } from "../../../shared/defaultValues";
import type { ObjcHookDeclaration } from "../../../shared/hook/hookDeclaration";
import type { ObjcHookTarget } from "../../../shared/output/frookyOutput";
import type { LaterHooks, Resolution } from "../../../shared/hook/hookManager";
import { isWaiting } from "../../../shared/hook/hookManager";
import type { InputParam } from "../../../shared/input/inputDecodableTypes";
import { normalizeInputParams } from "../../../shared/input/inputDecodableTypes";
import { readTypes } from "../../../shared/input/inputTypes";
import { logger } from "../../../shared/logger";
import { sleepMilliseconds } from "../../../shared/utils";
import type { ObjcHook } from "./objcHook";
import { implementingClassOf } from "./objcHook";
import type { ObjcHookOptions } from "./objcHookManager";
import { ObjcHookManager } from "./objcHookManager";
import { moduleRegistry } from "../../../shared/gum/moduleRegistry";
import { filteredCallCount } from "../../../shared/hook/hook";
import { unwoundCalls } from "../../../shared/hook/unwoundCalls";
import type { PlatformStackTrace } from "../../../shared/platformStackTrace";
import type { ObjcHookEvent } from "./objcHookEvent";
import { cModuleUnavailableReason } from "../../../shared/gum/cModule";
import { IosStackTrace } from "../../iosStackTrace";

// Frameworks that the target app doesn't load by itself, each with one of its classes. A framework stays loaded, so each
// test takes the next one. Not every version of iOS has all of them.
// A Simulator that has just booted takes seconds to load a framework, or to use one for the first time.
const FRAMEWORK_TIMEOUT_MS = 30_000;
// All loaded classes have 1.5 million methods, and more once other tests have loaded their frameworks.
const ALL_CLASSES_TIMEOUT_MS = 20_000;
// The first DebugSymbol.fromAddress() call on iOS Simulator indexes the dyld shared cache via CoreSymbolication.
const FIRST_SYMBOL_TIMEOUT_MS = 120_000;

const FRAMEWORKS = [
  ["WatchConnectivity", "WCSession"],
  ["AdSupport", "ASIdentifierManager"],
  ["MetricKit", "MXMetricManager"],
  ["CoreNFC", "NFCNDEFReaderSession"],
  ["ScreenTime", "STScreenTimeConfiguration"],
  ["Contacts", "CNContactStore"],
];

function unloadedFramework(): { objcClass: string; load: () => Module } {
  const canLoad = new NativeFunction(Module.getGlobalExportByName("dlopen_preflight"), "bool", ["pointer"]);
  for (let next = FRAMEWORKS.shift(); next !== undefined; next = FRAMEWORKS.shift()) {
    const [name, objcClass] = next;
    const path = `/System/Library/Frameworks/${name}.framework/${name}`;
    if (Process.findModuleByName(name) !== null || objcClass in ObjC.classes || !canLoad(Memory.allocUtf8String(path))) continue;
    return { objcClass, load: () => Module.load(path) };
  }
  throw new Error("All frameworks of this test are loaded already");
}

const CLASS_NAME = "FrookyObjcHookManagerTest";

// swizzles every method that can be, also where the Interceptor works, e.g. in the iOS Simulator
const SWIZZLE: ObjcHookOptions = { mechanism: "swizzle" };
// On an iPhone without a jailbreak, the Interceptor only works for code of the app.
const INTERCEPTOR: ObjcHookOptions = { codeSigningPolicy: "optional" };
const stackTrace: PlatformStackTrace = { build: () => ({ java: [], native: [] }) };
const nsString = (text: string): ObjC.Object => ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String(text));
const nsNumber = (value: number): ObjC.Object => ObjC.classes.NSNumber.numberWithInt_(value);

// A class of this test only, registered once per process: its methods run nowhere else, so every event is the test's
const TestClass: ObjC.Object =
  ObjC.classes[CLASS_NAME] ??
  ObjC.registerClass({
    name: CLASS_NAME,
    methods: {
      "- add:to:": { retType: "int", argTypes: ["int", "int"], implementation: (a: number, b: number) => a + b },
      // a double argument and return value, which take FP registers
      "- scale:": { retType: "double", argTypes: ["double"], implementation: (value: number) => value * 2 },
      "- echo:": { retType: "object", argTypes: ["object"], implementation: (value: ObjC.Object) => value },
      // an `id *` out parameter, like `NSError **`
      "- fill:": {
        types: "B24@0:8^@16",
        implementation: (out: NativePointer) => {
          out.writePointer(nsString("filled").handle);
          return true;
        },
      },
      // returns how many bytes it has written, like a method that reads a stream
      "- read:from:": {
        retType: "int",
        argTypes: ["pointer", "int"],
        implementation: (buffer: NativePointer) => {
          buffer.writeUtf8String("frooky");
          return 3;
        },
      },
      "- echoUnsignedInt:": { types: "I20@0:8I16", implementation: (value: number) => value },
      "- echoUnsignedChar:": { types: "C20@0:8C16", implementation: (value: number) => value },
      "+ version": { retType: "int", argTypes: [], implementation: () => 2 },
    },
  });

// subclasses of TestClass: one implements -add:to: itself, one inherits it
const OVERRIDING_NAME = `${CLASS_NAME}Overriding`;

const OverridingClass: ObjC.Object =
  ObjC.classes[OVERRIDING_NAME] ??
  ObjC.registerClass({
    name: OVERRIDING_NAME,
    super: TestClass,
    methods: { "- add:to:": { retType: "int", argTypes: ["int", "int"], implementation: (a: number, b: number) => a + b + 100 } },
  });

// a class whose -first:, -second: and +third: share one implementation, as a release build folds methods of the same
// machine code into one; -other: has its own
const FOLDED_NAME = `${CLASS_NAME}Folded`;

function registerFoldedClass(): ObjC.Object {
  const folded = ObjC.registerClass({
    name: FOLDED_NAME,
    methods: {
      "- first:": { retType: "object", argTypes: ["object"], implementation: (value: ObjC.Object) => value },
      "- other:": { retType: "object", argTypes: ["object"], implementation: (value: ObjC.Object) => value },
    },
  });
  const first = folded["- first:"];
  const types = Memory.allocUtf8String(first.types);
  const add = (cls: NativePointer, selector: string) => ObjC.api.class_addMethod(cls, ObjC.selector(selector), first.implementation, types);
  add(folded.handle, "second:");
  add(ObjC.api.object_getClass(folded.handle), "third:");
  return folded;
}

const FoldedClass: ObjC.Object = ObjC.classes[FOLDED_NAME] ?? registerFoldedClass();

// A class with an observable property, and one whose objects can observe it.
const OBSERVED_NAME = `${CLASS_NAME}Observed`;
const ObservedClass: ObjC.Object =
  ObjC.classes[OBSERVED_NAME] ??
  ObjC.registerClass({
    name: OBSERVED_NAME,
    methods: {
      "- token": { retType: "object", argTypes: [], implementation: () => nsString("abc") },
      "- setToken:": { retType: "void", argTypes: ["object"], implementation: () => {} },
    },
  });
const OBSERVER_NAME = `${CLASS_NAME}Observer`;
const ObserverClass: ObjC.Object =
  ObjC.classes[OBSERVER_NAME] ??
  ObjC.registerClass({
    name: OBSERVER_NAME,
    methods: { "- observeValueForKeyPath:ofObject:change:context:": { types: "v@:@@@^v", implementation: () => {} } },
  });

// A Swift class as the compiler names it.
const MANGLED_NAME = "_TtC13FrookyTestApp7Session";
const SwiftClass: ObjC.Object = ObjC.classes[MANGLED_NAME] ?? ObjC.registerClass({ name: MANGLED_NAME, super: TestClass });

async function resultsOf<T>(resolutions: Resolution<T>[]): Promise<T[]> {
  return Promise.all(
    resolutions.map(async (resolution) => {
      const result = await resolution;
      if (isWaiting(result)) throw new Error("expected a result, not a hook that waits for its class");
      return result;
    }),
  );
}

// the warnings resolveHooks() logs while it resolves `declarations`, and its hooks
async function resolveWithWarnings(manager: ObjcHookManager, declarations: ObjcHookDeclaration[]): Promise<[ObjcHook[], string[]]> {
  const warnSpy = spyOn(logger, "warn");
  try {
    const [hooks] = await resultsOf(await manager.resolveHooks(declarations));
    return [hooks!, warnSpy.mock.calls.map(([message]) => message as string)];
  } finally {
    warnSpy.mockRestore();
  }
}

function objcHook(method: string, overrides: Partial<ObjcHookDeclaration> = {}): ObjcHookDeclaration {
  return { objcClass: CLASS_NAME, method, hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS, ...overrides };
}

// The warnings about the classes of the hooks, which come once `install` has installed them
async function warningsAfter(install: () => void): Promise<string[]> {
  const warnSpy = spyOn(logger, "warn");
  const messages = () => warnSpy.mock.calls.map(([message]) => message as string);
  try {
    install();
    expect(messages()).toEqual([]);
    await sleepMilliseconds(500);
    return messages();
  } finally {
    warnSpy.mockRestore();
  }
}

const canCompileCModule = cModuleUnavailableReason() === undefined;
const itWithCModule = canCompileCModule ? it : it.skip;

// A new hook only takes effect once no thread runs a JavaScript callback, so call until it fires.
async function untilHooked(call: () => void, fired: () => boolean): Promise<void> {
  while (!fired()) {
    call();
    await sleepMilliseconds(5);
  }
}

const INHERITING_NAME = `${CLASS_NAME}Inheriting`;
const InheritingClass: ObjC.Object = ObjC.classes[INHERITING_NAME] ?? ObjC.registerClass({ name: INHERITING_NAME, super: TestClass });

// `value` declared as `int`: the low 32 bits of its IEEE 754 bits, as the int decoder reads the FP register
function doubleBitsAsInt(value: number): number {
  const bits = Memory.alloc(8);
  bits.writeDouble(value);
  return bits.readS32();
}

// Resolves and installs the hooks of `declarations`, calls `call` until one fires, and returns the events
async function eventsOf(
  declarations: ObjcHookDeclaration | ObjcHookDeclaration[],
  call: () => void,
  options?: ObjcHookOptions,
  platformStackTrace = stackTrace,
): Promise<ObjcHookEvent[]> {
  const events: ObjcHookEvent[] = [];
  const agent = { addEventToLog: (event: ObjcHookEvent) => events.push(event) } as unknown as AgentContext;
  const manager = new ObjcHookManager(platformStackTrace, agent, options);
  const resolved = await resultsOf(await manager.resolveHooks([declarations].flat()));
  expect(resolved).not.toContain(null);
  const hooks = resolved.flat() as ObjcHook[];
  // registerHooks() logs why a hook failed to install
  const warnSpy = spyOn(logger, "warn");
  const installed = manager.registerHooks(hooks);
  const warnings = warnSpy.mock.calls.map(([message]) => message as string);
  warnSpy.mockRestore();
  expect(warnings).toEqual([]);
  expect(installed).toBe(hooks.length);
  try {
    await untilHooked(call, () => events.length > 0);
  } finally {
    manager.unregisterHooks(hooks);
  }
  return events;
}

// The class that has the code.
const holderOf = (hook: ObjcHook): string => implementingClassOf(hook) ?? hook.objcClass;

describe("ObjcHookManager", () => {
  let instance: ObjC.Object;

  beforeAll(() => {
    instance = TestClass.alloc().init();
  });

  afterAll(() => {
    instance.release();
  });

  describe("resolveHooks()", () => {
    it("resolves a method by its selector, with the types of its type encoding", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);

      const [hooks] = await resultsOf(await manager.resolveHooks([objcHook("-add:to:")]));

      expect(hooks!).toHaveLength(1);
      const hook: ObjcHook = hooks![0];
      expect([hook.objcClass, hook.selector, hook.methodType]).toEqual([CLASS_NAME, "add:to:", "instance"]);
      expect(hook.params.map((param) => param.type)).toEqual(["int", "int"]);
      expect(hook.returns?.type).toBe("int");
      // the bridge's implementation is a NativeFunction, so compare the addresses
      expect(hook.address.toString()).toBe(TestClass["- add:to:"].implementation.toString());
    });

    it("tells instance and class methods apart by - and +", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);

      const [instanceHooks, classHooks, bothHooks] = await resultsOf(
        await manager.resolveHooks([objcHook("-version"), objcHook("+version"), objcHook("version")]),
      );

      expect(instanceHooks).toBeNull();
      expect(classHooks!.map((hook) => hook.methodType)).toEqual(["class"]);
      expect(bothHooks!.map((hook) => hook.methodType)).toEqual(["class"]);
    });

    it("matches a selector pattern against the methods of the class", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);

      const [hooks] = await resultsOf(await manager.resolveHooks([objcHook("-*:")]));

      const selectors = hooks!.filter((hook) => hook.objcClass === CLASS_NAME).map((hook) => hook.selector);
      for (const selector of ["add:to:", "scale:", "echo:", "fill:"]) expect(selectors).toContain(selector);
      for (const hook of hooks!) expect(hook.methodType).toBe("instance");
    });

    it("matches a class name pattern against the classes that implement the method", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);

      const [hooks] = await resultsOf(await manager.resolveHooks([objcHook("+stringWithUTF8String:", { objcClass: "NSStrin*" })]));

      expect(hooks!.map((hook) => hook.objcClass)).toEqual(["NSString"]);
    });

    it("skips a method with another number of params than it takes", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);
      const warnSpy = spyOn(logger, "warn");
      const params = normalizeInputParams([["int", "a"]], DEFAULT_DECODER_SETTINGS);

      const [hooks] = await resultsOf(await manager.resolveHooks([objcHook("-add:to:", { params })]));
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect(hooks).toBeNull();
      expect(messages[0]).toBe(
        `Skipping hook for '- add:to:' of class '${CLASS_NAME}': 1 param declared, but the method takes 2 (without self and _cmd)`,
      );
    });

    it("keeps the type encoding's types beside declared params and warns about one of another register class", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);
      const params = normalizeInputParams([["int", "value"]], DEFAULT_DECODER_SETTINGS);

      const [hooks, messages] = await resolveWithWarnings(manager, [objcHook("-scale:", { params })]);

      expect([hooks[0].params.map((param) => param.type), hooks[0].encodedArgTypes, hooks[0].encodedReturnType]).toEqual([
        ["int"],
        ["double"],
        "double",
      ]);
      expect(messages).toEqual([
        `Param 1 'value' of -[${CLASS_NAME} scale:] is declared as 'int', but the method takes 'double', which is passed in a floating-point register: frooky reads it from there and decodes it as 'int'`,
      ]);
    });

    it("doesn't warn about a declared type of the same register class", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);
      const params = normalizeInputParams(
        [
          ["long", "a"],
          ["NSInteger", "b"],
        ],
        DEFAULT_DECODER_SETTINGS,
      );

      const [hooks, messages] = await resolveWithWarnings(manager, [objcHook("-add:to:", { params })]);

      expect(hooks.map((hook) => hook.encodedArgTypes)).toEqual([["int", "int"]]);
      expect(messages.filter((message) => message.startsWith("Param"))).toEqual([]);
    });

    // Without C code, i.e. on an iPhone without a jailbreak, frooky swizzles these methods.
    itWithCModule(
      "tells after the installation which methods share the implementation of a hooked one, whose calls the hook records too",
      async () => {
        const manager = new ObjcHookManager(stackTrace, {} as AgentContext);
        const [one, pattern] = (await resultsOf(
          await manager.resolveHooks([objcHook("-first:", { objcClass: FOLDED_NAME }), objcHook("-*:", { objcClass: FOLDED_NAME })]),
        )) as ObjcHook[][];
        expect([one.length, pattern.map((hook) => hook.selector).sort()]).toEqual([1, ["first:", "other:", "second:"]]);
        expect(FoldedClass["- second:"].implementation.toString()).toBe(FoldedClass["- first:"].implementation.toString());
        try {
          const messages = await warningsAfter(() => {
            manager.registerHooks(one, "one.yaml");
            manager.registerHooks(pattern, "pattern.yaml");
          });

          // in the order of the class's method lists, which the runtime doesn't fix
          const shared =
            /^3 methods of \S+ share one implementation \((.+)\), as a release build folds methods of the same machine code into one: (.+)$/;
          const [first, both] = messages.map((message) => message.match(shared));
          expect([first?.[1].split(", ").sort(), first?.[2]]).toEqual([
            ["+third:", "-first:", "-second:"],
            "the hook of -first: records the calls of all of them as its own (one.yaml)",
          ]);
          expect([both?.[1].split(", ").sort(), both?.[2].replace(/-first:, -second:|-second:, -first:/, "<hooked>")]).toEqual([
            ["+third:", "-first:", "-second:"],
            "the hooks of <hooked> each record the calls of all of them as their own (pattern.yaml)",
          ]);
          expect(messages).toHaveLength(2);
        } finally {
          manager.unregisterHooks([...one, ...pattern]);
        }
      },
    );

    it("says nothing about the methods that share the implementation of a swizzled one, whose calls the hook doesn't record", async () => {
      const events: ObjcHookEvent[] = [];
      const agent = { addEventToLog: (event: ObjcHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new ObjcHookManager(stackTrace, agent, SWIZZLE);
      const [hooks] = await resultsOf(await manager.resolveHooks([objcHook("-first:", { objcClass: FOLDED_NAME })]));
      const folded = FoldedClass.alloc().init();
      try {
        expect(await warningsAfter(() => manager.registerHooks(hooks!))).toEqual([]);
        folded.second_(nsString("second"));
        folded.first_(nsString("first"));

        expect(events.map((event) => event.argsIn![0].value)).toEqual([{ type: "NSString", value: "first" }]);
      } finally {
        manager.unregisterHooks(hooks!);
        folded.release();
      }
    });

    it("goes up to the closest code of the class, and never down to a subclass that has its own", async () => {
      expect(InheritingClass.$superClass?.$className).toBe(CLASS_NAME);
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);
      const hooksOf = async (objcClass: string) => {
        const [hooks, messages] = await resolveWithWarnings(manager, [objcHook("-add:to:", { objcClass })]);
        expect(messages).toEqual([]);
        return hooks.map((hook) => [hook.objcClass, implementingClassOf(hook)]);
      };

      expect(await hooksOf(CLASS_NAME)).toEqual([[CLASS_NAME, undefined]]);
      expect(await hooksOf(INHERITING_NAME)).toEqual([[INHERITING_NAME, CLASS_NAME]]);
      expect(await hooksOf(OVERRIDING_NAME)).toEqual([[OVERRIDING_NAME, undefined]]);
    });

    it("doesn't run the +initialize of a subclass in which it finds the code, as the app does when it uses the class first", async () => {
      let initialized = 0;
      const name = `${CLASS_NAME}Lazy${Date.now()}`;
      const Lazy = ObjC.registerClass({
        name,
        super: ObjC.classes.NSUUID,
        methods: {
          "- UUIDString": { retType: "object", argTypes: [], implementation: () => nsString("lazy") },
          "+ initialize": { retType: "void", argTypes: [], implementation: () => void initialized++ },
        },
      });
      expect(initialized).toBe(0);
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);
      const declarations = ["-UUIDString", "-UUIDS*"].map((method) => objcHook(method, { objcClass: "NSUUID" }));
      const [byName, byPattern] = (await resultsOf(await manager.resolveHooks(declarations))) as ObjcHook[][];
      try {
        expect(byName.map(holderOf)).toContain(name);
        expect(byPattern.map(holderOf)).toContain(name);
        expect(manager.registerHooks([...byName, ...byPattern])).toBe(byName.length + byPattern.length);
        expect(initialized).toBe(0);
      } finally {
        manager.unregisterHooks([...byName, ...byPattern]);
      }
      Lazy.alloc().init().release();
      expect(initialized).toBe(1);
    });

    it(
      "looks for a method in every loaded class, also in those of iOS that end the app if they get a message",
      async () => {
        const manager = new ObjcHookManager(stackTrace, {} as AgentContext);
        const selector = "-URLSession:didReceiveChallenge:completionHandler:";

        const [everyClass, implementing] = await Promise.all(
          ["*", "NSURLSessionDelegate"].map(async (objcClass) => {
            const [hooks] = await resultsOf(await manager.resolveHooks([objcHook(selector, { objcClass })]));
            return hooks!.map(holderOf);
          }),
        );

        expect(implementing.length).toBeGreaterThan(5);
        expect(implementing.filter((objcClass) => !everyClass.includes(objcClass))).toEqual([]);
      },
      ALL_CLASSES_TIMEOUT_MS,
    );

    it("reports a mistake in the hook file once, and not for each implementation", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);
      const hookWith = (...types: string[]) =>
        objcHook("-member:", { objcClass: "NSSet", params: normalizeInputParams(types, DEFAULT_DECODER_SETTINGS) });

      const [, tooMany] = await resolveWithWarnings(manager, [hookWith("id", "int")]);
      const [hooks, wrongType] = await resolveWithWarnings(manager, [hookWith("double")]);

      expect(tooMany.filter((message) => message.startsWith("Skipping hook"))).toHaveLength(1);
      expect(hooks.length).toBeGreaterThan(1);
      expect(wrongType).toHaveLength(1);
    });

    it("warns once about a declaration with many hooks, with their number", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);

      const [hooks, messages] = await resolveWithWarnings(manager, [
        objcHook("-*", { objcClass: "NSSet" }),
        objcHook("-count", { objcClass: "NSSet" }),
      ]);
      const overriding = hooks.filter((hook) => holderOf(hook) !== "NSSet").length;

      expect(hooks.length).toBeGreaterThan(100);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain(`'-[NSSet *]' hooks ${hooks.length} methods, ${overriding} of them in subclasses or implementations. `);
    });

    it("leaves out the class that the runtime creates for an observed object, whose setters call those of its own class", async () => {
      const [observed, observer] = [ObservedClass.alloc().init(), ObserverClass.alloc().init()];
      observed.addObserver_forKeyPath_options_context_(observer, nsString("token"), 0, NULL);
      try {
        expect(observed.$className).toBe(`NSKVONotifying_${OBSERVED_NAME}`);
        const manager = new ObjcHookManager(stackTrace, {} as AgentContext);
        for (const declaration of [{ objcClass: OBSERVED_NAME }, { objcClass: `*${OBSERVED_NAME}` }]) {
          const [hooks, messages] = await resolveWithWarnings(manager, [objcHook("-setToken:", declaration)]);
          expect([hooks.map((hook) => hook.objcClass), messages]).toEqual([[OBSERVED_NAME], []]);
        }
        const events = await eventsOf(objcHook("-setToken:", { objcClass: OBSERVED_NAME }), () => observed.setToken_(nsString("new")));
        expect(events.map((event) => [event.objcClass, event.objectClass])).toEqual([[OBSERVED_NAME, undefined]]);
      } finally {
        observed.removeObserver_forKeyPath_(observer, nsString("token"));
      }
    });

    it("finds an inherited method by both names of a Swift class, the mangled one and the one with its module", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);

      for (const objcClass of [MANGLED_NAME, "FrookyTestApp.Session"]) {
        const [hooks] = await resultsOf(await manager.resolveHooks([objcHook("-echo:", { objcClass })]));

        expect(hooks?.map((hook) => [hook.objcClass, implementingClassOf(hook)])).toEqual([[SwiftClass.$className, CLASS_NAME]]);
      }
    });

    it("waits for a class that isn't loaded", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);

      const [resolution] = await manager.resolveHooks([objcHook("-anything", { objcClass: "FrookyClassThatIsNeverLoaded" })]);

      expect(isWaiting(await resolution)).toBeTruthy();
    });

    it("resolves the methods of a class once the framework that has it loads", async () => {
      const framework = unloadedFramework();
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);

      const [resolution] = await manager.resolveHooks([objcHook("-*", { objcClass: framework.objcClass })]);
      const result = await resolution;
      if (!isWaiting(result)) throw new Error(`expected the hook to wait for ${framework.objcClass}`);
      framework.load();
      const hooks = await result.waiting;

      expect(hooks!.length).toBeGreaterThan(0);
      for (const hook of hooks!) expect(hook).toMatchObject({ objcClass: framework.objcClass, methodType: "instance" });
    });

    it(
      "stops waiting for an unloaded class once its declaration is removed",
      async () => {
        const framework = unloadedFramework();
        const manager = new ObjcHookManager(stackTrace, {} as AgentContext);
        const registerSpy = spyOn(manager, "registerHooks");
        const cancellations: (() => void)[] = [];
        let removed = false;
        const later: LaterHooks<ObjcHook[]> = {
          wanted: () => !removed,
          installed: () => {},
          onRemoved: (_i, cancel) => cancellations.push(cancel),
        };

        try {
          const [resolution] = await manager.resolveHooks([objcHook("-*", { objcClass: framework.objcClass })], undefined, later);
          const result = await resolution;
          if (!isWaiting(result)) throw new Error(`expected the hook to wait for ${framework.objcClass}`);
          removed = true;
          for (const cancel of cancellations) cancel();
          framework.load();
          await sleepMilliseconds(300);

          expect(registerSpy).not.toHaveBeenCalled();
          expect(await Promise.race([result.waiting.then(() => "settled"), sleepMilliseconds(100).then(() => "pending")])).toBe("pending");
        } finally {
          registerSpy.mockRestore();
        }
      },
      FRAMEWORK_TIMEOUT_MS,
    );

    it(
      "matches a class pattern once a framework with a matching class loads",
      async () => {
        const framework = unloadedFramework();
        const pattern = `${framework.objcClass.slice(0, -1)}*`;
        const manager = new ObjcHookManager(stackTrace, {} as AgentContext);

        const [resolution] = await manager.resolveHooks([objcHook("-*", { objcClass: pattern })]);
        const result = await resolution;
        if (!isWaiting(result)) throw new Error(`expected the hook to wait for ${pattern}`);
        framework.load();
        const hooks = await result.waiting;

        expect(hooks!.map((hook) => hook.objcClass)).toContain(framework.objcClass);
      },
      FRAMEWORK_TIMEOUT_MS,
    );
  });

  describe("crashHookLookup()", () => {
    const currentImplementation = (hook: ObjcHook): NativePointer => ObjC.api.method_getImplementation(hook.methodHandle!).strip();

    async function installed(options: ObjcHookOptions, declaration: ObjcHookDeclaration): Promise<{ manager: ObjcHookManager; hooks: ObjcHook[] }> {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext, options);
      const [hooks] = await resultsOf(await manager.resolveHooks([declaration]));
      expect(manager.registerHooks(hooks!)).toBe(hooks!.length);
      return { manager, hooks: hooks! };
    }

    it("knows the callback a swizzled method points to", async () => {
      const { manager, hooks } = await installed(SWIZZLE, objcHook("-add:to:"));
      const lookup = manager.crashHookLookup();
      const callback = currentImplementation(hooks[0]);
      try {
        expect(callback.toString()).not.toBe(hooks[0].address.strip().toString());
        expect([lookup.isInHookedCode(callback), lookup.describeHookedFunctionAt(callback), lookup.describeHooksInModulesOf([callback])]).toEqual([
          true,
          `-[${CLASS_NAME} add:to:]`,
          [`-[${CLASS_NAME} add:to:]`],
        ]);
      } finally {
        manager.unregisterHooks(hooks);
      }
      expect(lookup.isInHookedCode(callback)).toBe(false);
    });

    it("knows the module of a hooked method's implementation, also when the Interceptor hooks it", async () => {
      const { manager, hooks } = await installed({}, objcHook("+stringWithUTF8String:", { objcClass: "NSString" }));
      const lookup = manager.crashHookLookup();
      const module = Process.getModuleByAddress(hooks[0].address.strip());
      try {
        expect([lookup.isInHookedCode(module.base), lookup.describeHooksInModulesOf([module.base])]).toEqual([
          true,
          ["+[NSString stringWithUTF8String:]"],
        ]);
        expect(lookup.describeHookedFunctionAt(currentImplementation(hooks[0]))).toBe("+[NSString stringWithUTF8String:]");
      } finally {
        manager.unregisterHooks(hooks);
      }
      expect(lookup.isInHookedCode(module.base)).toBe(false);
    });
  });

  it("builds no stack trace for a call that the argFilter drops", async () => {
    const build = fn(() => ({ java: [], native: [] }));
    const manager = new ObjcHookManager({ build } as unknown as PlatformStackTrace, {} as AgentContext);
    const [hook] = (
      await resultsOf(
        await manager.resolveHooks([
          objcHook("-add:to:", {
            hookSettings: { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true },
            params: normalizeInputParams([
              ["int", "a"],
              ["int", "b", { argFilter: { equals: 7 } }],
            ]),
          }),
        ]),
      )
    ).flat() as ObjcHook[];
    expect(manager.registerHooks([hook])).toBe(1);
    try {
      await untilHooked(
        () => instance.add_to_(2, 3),
        () => filteredCallCount(hook) > 0,
      );
      expect(build).not.toHaveBeenCalled();
    } finally {
      manager.unregisterHooks([hook]);
    }
  });

  for (const [name, options] of [["the Interceptor", undefined] as const, ["a swizzle", SWIZZLE] as const]) {
    it(`drops and counts the calls whose return value doesn't match the returnFilter, with ${name}`, async () => {
      const events: ObjcHookEvent[] = [];
      const agent = { addEventToLog: (event: ObjcHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new ObjcHookManager(stackTrace, agent, options);
      const returns = { ...DEFAULT_DECODER_SETTINGS, returnFilter: { equals: 5 } };
      const [hook] = (await resultsOf(await manager.resolveHooks([objcHook("-add:to:", { returns })]))).flat() as ObjcHook[];
      expect(manager.registerHooks([hook])).toBe(1);
      try {
        await untilHooked(
          () => instance.add_to_(1, 1),
          () => filteredCallCount(hook) > 0,
        );
        expect(events).toHaveLength(0);
        instance.add_to_(2, 3);
        expect(events.map((event) => event.returnValue?.value)).toEqual([5]);
      } finally {
        manager.unregisterHooks([hook]);
      }
    });

    // QuickJS frees an object that refers to itself only with its garbage collector, which stops the hooks of all threads.
    // V8 frees every object like that.
    (Script.runtime === "QJS" ? it : it.skip)(`frees the object of a call when the method returns, with ${name}`, async () => {
      const manager = new ObjcHookManager(stackTrace, { addEventToLog: () => {} } as unknown as AgentContext, options);
      const [hook] = (await resultsOf(await manager.resolveHooks([objcHook("-add:to:")]))).flat() as ObjcHook[];
      const tid = Process.getCurrentThreadId();
      let call: WeakRef<object> | undefined;
      const { enter } = unwoundCalls;
      unwoundCalls.enter = (running, handler) => {
        if (Process.getCurrentThreadId() === tid) call = new WeakRef(running);
        enter.call(unwoundCalls, running, handler);
      };
      expect(manager.registerHooks([hook])).toBe(1);
      try {
        await untilHooked(
          () => instance.add_to_(1, 1),
          () => call !== undefined,
        );
      } finally {
        manager.unregisterHooks([hook]);
        unwoundCalls.enter = enter;
      }

      expect(call!.deref()).toBeUndefined();
    });
  }

  it("skips a hook with a returnFilter on a method that returns nothing", async () => {
    const manager = new ObjcHookManager(stackTrace, {} as AgentContext);
    const returns = { ...DEFAULT_DECODER_SETTINGS, returnFilter: { equals: 1 } };
    const declaration = { ...objcHook("-setToken:", { returns }), objcClass: OBSERVED_NAME };
    const hooks = (await resultsOf(await manager.resolveHooks([declaration]))).flat() as ObjcHook[];
    const warnSpy = spyOn(logger, "warn");
    try {
      expect(manager.registerHooks(hooks)).toBe(0);
      expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
        `Failed to hook -[${OBSERVED_NAME} setToken:]: Error: it has a 'returnFilter', but returns no value`,
      ]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  describe("events", () => {
    it("decodes C arguments and the return value of an instance method, with the receiver's objectId", async () => {
      const events = await eventsOf(objcHook("-add:to:"), () => instance.add_to_(2, 3));

      const event = events[0];
      expect([event.objcClass, event.method]).toEqual([CLASS_NAME, "-add:to:"]);
      expect(event.argsIn!.map((arg) => arg.value)).toEqual([2, 3]);
      expect(event.returnValue!.value).toBe(5);
      expect(event.objectId).toBeDefined();
    });

    it("records a call once per hook when three hooks with return values hook the method", async () => {
      const events = await eventsOf([objcHook("-add:to:"), objcHook("-add:*"), objcHook("-*:to:")], () => instance.add_to_(2, 3));

      expect(events.map((event) => [event.method, event.returnValue!.value])).toEqual(Array(3).fill(["-add:to:", 5]));
    });

    it("reads double arguments and return values from the FP registers", async () => {
      const events = await eventsOf(objcHook("-scale:"), () => instance.scale_(1.5));

      expect(events[0].argsIn!.map((arg) => arg.value)).toEqual([1.5]);
      expect(events[0].returnValue!.value).toBe(3);
    });

    it("reads a double argument declared as int from its FP register and decodes it as int", async () => {
      const params = normalizeInputParams([["int", "value"]], DEFAULT_DECODER_SETTINGS);
      let result: number | undefined;

      const events = await eventsOf(objcHook("-scale:", { params }), () => (result = instance.scale_(0.1)));

      expect(result).toBe(0.2);
      expect(events[0].argsIn!.map((arg) => arg.value)).toEqual([doubleBitsAsInt(0.1)]);
      expect(events[0].returnValue!.value).toBe(0.2);
    });

    it("decodes unsigned numbers by the type encoding, also those that a signed type would show as negative", async () => {
      const int = await eventsOf(objcHook("-echoUnsignedInt:"), () => instance.echoUnsignedInt_(4000000000));
      const char = await eventsOf(objcHook("-echoUnsignedChar:"), () => instance.echoUnsignedChar_(200));

      expect([int[0].argsIn, int[0].returnValue]).toEqual([
        [{ type: "unsigned int", value: 4000000000 }],
        { type: "unsigned int", value: 4000000000 },
      ]);
      expect([char[0].argsIn, char[0].returnValue]).toEqual([[{ type: "unsigned char", value: 200 }], { type: "unsigned char", value: 200 }]);
    });

    it("knows the names of C types that types defines", async () => {
      const types = readTypes({ GLenum: "unsigned int" });
      const [event] = await eventsOf(objcHook("-echoUnsignedInt:", { types, params: normalizeInputParams([["GLenum", "mode"]]) }), () =>
        instance.echoUnsignedInt_(3),
      );

      expect(event.argsIn).toEqual([{ type: "GLenum", name: "mode", value: 3 }]);
    });

    it("takes the limits of a value from the hook, from the return value's own settings and from types", async () => {
      const [whole, cut] = ["frooky", "fro..."].map((value) => ({ type: "NSString", value }));
      const settings: [Partial<ObjcHookDeclaration>, arg: typeof whole, returned: typeof whole][] = [
        [{ decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS, maxLength: 3 } }, cut, cut],
        [{ returns: { ...DEFAULT_DECODER_SETTINGS, maxLength: 3 } }, whole, cut],
        [{ types: readTypes({ NSString: { maxLength: 3 } }) }, cut, cut],
      ];
      for (const [declaration, arg, returned] of settings) {
        const [event] = await eventsOf(objcHook("-echo:", declaration), () => instance.echo_(nsString("frooky")));
        expect([event.argsIn![0].value, event.returnValue!.value]).toEqual([arg, returned]);
      }
    });

    it("decodes the part of a buffer that another argument and the return value name", async () => {
      const params = normalizeInputParams([
        ["void *", "buffer", { direction: "out", decoder: "string", slice: { offset: "start", length: "$ret" } }],
        ["int", "start"],
      ]);
      const buffer = Memory.alloc(16);

      const events = await eventsOf(objcHook("-read:from:", { params }), () => instance.read_from_(buffer, 2));

      expect(events[0].argsOut).toEqual([{ type: "void *", name: "buffer", value: "ook" }]);
    });

    it("decodes an id by its runtime class", async () => {
      const events = await eventsOf(objcHook("-echo:"), () => instance.echo_(nsString("Welcome OWASP MASCon")));

      expect(events[0].argsIn![0].value).toEqual({ type: "NSString", value: "Welcome OWASP MASCon" });
      expect(events[0].returnValue!.value).toEqual({ type: "NSString", value: "Welcome OWASP MASCon" });
    });

    it("shows the class of an object as objectClass if the declared type doesn't name it", async () => {
      const shownOf = async (type: string, object: ObjC.Object | NativePointer, settings = {}) => {
        const params = normalizeInputParams([[type, "value", settings]], DEFAULT_DECODER_SETTINGS);
        const [event] = await eventsOf(objcHook("-echo:", { params }), () => instance.echo_(object));
        return JSON.parse(event.toJsonText()).argsIn[0];
      };
      const text = nsString("alice");
      const [object, id] = [ObjC.classes.NSObject.alloc().init(), { type: "id", name: "value" }];
      const shownObject = `NSObject@${object.handle}`;

      expect(await shownOf("id", text)).toEqual({ ...id, objectClass: "NSString", value: "alice" });
      expect(await shownOf("NSString *", text)).toEqual({ type: "NSString *", name: "value", value: "alice" });
      expect(await shownOf("NSObject *", text)).toEqual({ type: "NSObject *", name: "value", objectClass: "NSString", value: "alice" });
      expect(await shownOf("id", ObjC.classes.NSArray.arrayWithObject_(text))).toEqual({
        ...id,
        objectClass: "NSArray",
        value: [{ type: "NSString", value: "alice" }],
      });
      expect(await shownOf("id", NULL)).toEqual({ ...id, value: null });
      expect(await shownOf("id", text, { decoder: "string" })).toEqual({ ...id, value: "alice" });
      // Its class and address, and a text of the app that looks like this.
      expect(await shownOf("id", object)).toEqual({ ...id, value: shownObject });
      expect(await shownOf("id", nsString(shownObject))).toEqual({ ...id, objectClass: "NSString", value: shownObject });
      object.release();
    });

    it("decodes an object that is declared by the name of a typedef, e.g. of NSString *", async () => {
      for (const type of ["NSNotificationName", "NSErrorDomain", "FrookyTestKey"]) {
        const params = normalizeInputParams([[type, "value"]], DEFAULT_DECODER_SETTINGS);
        const events = await eventsOf(objcHook("-echo:", { params }), () => instance.echo_(nsString("loggedIn")));

        expect(events[0].argsIn).toEqual([{ type, name: "value", value: { type: "NSString", value: "loggedIn" } }]);
      }
    });

    it("decodes an out parameter when the method returns", async () => {
      const params = normalizeInputParams([["id *", "result", { direction: "out" }]], DEFAULT_DECODER_SETTINGS);
      const out = Memory.alloc(Process.pointerSize);

      const events = await eventsOf(objcHook("-fill:", { params }), () => {
        out.writePointer(NULL);
        instance.fill_(out);
      });

      expect(events[0].argsIn).toEqual([]);
      expect(events[0].argsOut!.map((arg) => [arg.name, arg.value])).toEqual([["result", { type: "NSString", value: "filled" }]]);
      expect(events[0].returnValue!.value).toBe(true);
    });

    it("records the calls on a subclass that inherits the method, but not on one that has its own", async () => {
      const overriding = OverridingClass.alloc().init();
      const inheriting = InheritingClass.alloc().init();
      try {
        const events = await eventsOf(objcHook("-add:to:"), () => {
          overriding.add_to_(1, 2);
          inheriting.add_to_(3, 4);
        });

        const calls = events.map((event) => [event.objcClass, event.returnValue?.value].join());
        expect([...new Set(calls)]).toEqual([`${CLASS_NAME},7`]);
      } finally {
        overriding.release();
        inheriting.release();
      }
    });

    it("records an inherited method only for the named class and its subclasses", async () => {
      const inheriting = InheritingClass.alloc().init();
      try {
        const declaration = { ...objcHook("-add:to:"), objcClass: inheriting.$className };
        const events = await eventsOf(declaration, () => {
          instance.add_to_(1, 2);
          inheriting.add_to_(3, 4);
        });

        const calls = events.map((event) => [event.objcClass, event.objectClass, event.returnValue?.value]);
        expect(new Set(calls.map(String))).toEqual(new Set([[inheriting.$className, undefined, 7].join()]));
      } finally {
        inheriting.release();
      }
    });

    it("names the class of the object if a pattern of classes inherits the method", async () => {
      const inheriting = InheritingClass.alloc().init();
      const swift = SwiftClass.alloc().init();
      try {
        const declarations = [`${CLASS_NAME}Inherit*`, "*FrookyTestApp*"].map((objcClass) => objcHook("-scale:", { objcClass }));
        const events = await eventsOf(declarations, () => {
          instance.scale_(1);
          inheriting.scale_(2);
          swift.scale_(3);
        });

        const calls = events.map((event) => [event.objcClass, event.returnValue?.value].join());
        expect([...new Set(calls)].sort()).toEqual([`${INHERITING_NAME},4`, `${SwiftClass.$className},6`].sort());
      } finally {
        inheriting.release();
        swift.release();
      }
    });

    it("names the closest class that fits the pattern, if several of them inherit the method", async () => {
      const name = `${INHERITING_NAME}More`;
      const moreClass = ObjC.classes[name] ?? ObjC.registerClass({ name, super: InheritingClass });
      const objects = [InheritingClass, moreClass].map((objcClass) => objcClass.alloc().init());
      try {
        const events = await eventsOf(objcHook("-scale:", { objcClass: `${INHERITING_NAME}*` }), () => objects.forEach((object) => object.scale_(1)));

        expect([...new Set(events.map(({ objcClass, objectClass }) => `${objcClass} ${objectClass}`))].sort()).toEqual([
          `${INHERITING_NAME} undefined`,
          `${name} undefined`,
        ]);
      } finally {
        for (const object of objects) object.release();
      }
    });

    it("records an inherited class method only for the named class", async () => {
      const declaration = { ...objcHook("+version"), objcClass: InheritingClass.$className };
      const events = await eventsOf(declaration, () => {
        TestClass.version();
        InheritingClass.version();
      });

      expect(new Set(events.map((event) => event.objcClass))).toEqual(new Set([InheritingClass.$className]));
      expect(events[0].objectClass).toBeUndefined();
    });

    it("names the subclass that a class method was called on, without an objectId", async () => {
      const events = await eventsOf(objcHook("+version"), () => InheritingClass.version());

      const { objcClass, objectClass, ...others } = JSON.parse(events[0].toJsonText());
      expect([objcClass, objectClass]).toEqual([CLASS_NAME, INHERITING_NAME]);
      expect(others).not.toHaveProperty("objectId");
    });

    it("shows the return value of a method that returns nothing as void", async () => {
      const events = await eventsOf({ ...objcHook("-setBool:forKey:"), objcClass: "NSUserDefaults" }, () =>
        ObjC.classes.NSUserDefaults.standardUserDefaults().setBool_forKey_(true, nsString("frooky")),
      );

      expect(events[0].returnValue).toEqual({ type: "void", value: null });
    });

    it("gives an object with `objectId: true` the objectId of the events about it", async () => {
      const params = normalizeInputParams([["id", "value", { objectId: true }]]);
      const events = await eventsOf(objcHook("-echo:", { params }), () => instance.echo_(instance));

      expect(events[0].argsIn![0]).toMatchObject({ type: "id", name: "value", objectId: events[0].objectId });
      expect(events[0].objectId).toBeDefined();
    });

    it("writes an object without anything to show by its class and address, also with `objectId: true`", async () => {
      const object = ObjC.classes.NSObject.alloc().init();
      const address = String(object.handle);
      try {
        for (const objectId of [true, false]) {
          const params = normalizeInputParams([["NSObject *", "value", { objectId }]]);
          const events = await eventsOf(objcHook("-echo:", { params }), () => instance.echo_(object));
          const shown = { type: "NSObject *", name: "value", value: `NSObject@${address}` };

          expect(JSON.parse(events[0].toJsonText()).argsIn).toEqual([objectId ? { ...shown, objectId: address } : shown]);
        }
      } finally {
        object.release();
      }
    });

    it("records a class method without objectId", async () => {
      const events = await eventsOf(objcHook("+version"), () => TestClass.version());

      expect(events[0].method).toMatch(/^\+/);
      expect(events[0].objectId).toBeUndefined();
      expect(events[0].returnValue!.value).toBe(2);
    });
  });

  describe("caller filters", () => {
    // NSInvocation's -invoke sends the message from its framework's code, so that module is the caller of -scale:
    const invokingModule = (): string => moduleRegistry.findByAddress(ObjC.classes.NSInvocation["- invoke"].implementation.strip())!.name;

    function invokeScale(value: number): number {
      const selector = ObjC.selector("scale:");
      const invocation = ObjC.classes.NSInvocation.invocationWithMethodSignature_(instance.methodSignatureForSelector_(selector));
      invocation.setSelector_(selector);
      invocation.setTarget_(instance);
      const arg = Memory.alloc(8);
      arg.writeDouble(value);
      invocation.setArgument_atIndex_(arg, 2);
      invocation.invoke();
      const result = Memory.alloc(8);
      invocation.getReturnValue_(result);
      return result.readDouble();
    }

    // Installs the hooks of `declarations` with Frida's Interceptor and returns the manager, its hooks, the events they
    // record and the debug messages logged since
    async function installFiltered(declarations: ObjcHookDeclaration[]) {
      const events: ObjcHookEvent[] = [];
      const manager = new ObjcHookManager(stackTrace, { addEventToLog: (event: ObjcHookEvent) => events.push(event) } as unknown as AgentContext);
      const hooks = (await resultsOf(await manager.resolveHooks(declarations))).flat() as ObjcHook[];
      const debugSpy = spyOn(logger, "debug");
      const debug = () => debugSpy.mock.calls.map(([message]) => String(message));
      return { manager, hooks, events, debug, restore: () => debugSpy.mockRestore() };
    }

    const filtered = (overrides: Partial<ObjcHookDeclaration["hookSettings"]> = {}) =>
      objcHook("-scale:", { hookSettings: { ...DEFAULT_HOOK_SETTINGS, callerFilter: { equals: invokingModule() }, ...overrides } });
    const valuesOf = (events: ObjcHookEvent[]) => events.map((event) => [event.argsIn!.map((arg) => arg.value), event.returnValue!.value]);

    itWithCModule("checks the callerFilter in native code, with the double argument and return value of the calls from its module", async () => {
      const { manager, hooks, events, debug, restore } = await installFiltered([filtered()]);
      try {
        expect(manager.registerHooks(hooks)).toBe(1);
        expect(debug()).toContain(`Caller filter on -[${CLASS_NAME} scale:]: checked in native code`);
        await untilHooked(
          () => invokeScale(1.5),
          () => events.length > 0,
        );
        events.length = 0;
        const filteredBefore = filteredCallCount(hooks[0]);

        instance.scale_(1.5);
        instance.scale_(1.5);
        expect(invokeScale(2.5)).toBe(5);

        expect(valuesOf(events)).toEqual([[[2.5], 5]]);
        expect(filteredCallCount(hooks[0]) - filteredBefore).toBe(2);
      } finally {
        restore();
        manager.unregisterHooks(hooks);
      }
    });

    itWithCModule("switches to the JS listener while a hook on the same method records stack traces, and back", async () => {
      const { manager, hooks, events, debug, restore } = await installFiltered([filtered(), filtered({ nativeStackTrace: true })]);
      const [plain, tracing] = hooks;
      try {
        expect(manager.registerHooks([plain])).toBe(1);
        expect(manager.registerHooks([tracing])).toBe(1);
        expect(debug()).toContain(`Caller filter on -[${CLASS_NAME} scale:]: checked in JS, as a hook records stack traces`);
        await untilHooked(
          () => invokeScale(1.5),
          () => events.length > 1,
        );

        manager.unregisterHooks([tracing]);
        // once for the first hook, once when the tracing hook is gone
        expect(debug().filter((message) => message === `Caller filter on -[${CLASS_NAME} scale:]: checked in native code`)).toHaveLength(2);
        events.length = 0;
        await untilHooked(
          () => invokeScale(1.5),
          () => events.length > 0,
        );
        expect(valuesOf(events)).toContainEqual([[1.5], 3]);
      } finally {
        restore();
        manager.unregisterHooks(hooks);
      }
    });
  });

  // Swift classes of the target app (tests/target-apps/ios/value-passing) whose `@objc dynamic` methods Swift bridges
  // its String, Data, Array, Dictionary and URL for.
  describe("MastgObjcTest of the target app", () => {
    const appHook = (method: string, params?: InputParam[], objcClass = "MastgObjcTest") =>
      objcHook(method, params ? { objcClass, params: normalizeInputParams(params, DEFAULT_DECODER_SETTINGS) } : { objcClass });

    const valuesOf = (events: ObjcHookEvent[]) => [events[0].argsIn!.map((arg) => arg.value), events[0].returnValue?.value];

    // A method of TestClass with the code of one of the app, as if it had another type encoding.
    const addAppMethod = (selector: string, encoding: string, code: string) => {
      const { implementation } = ObjC.classes.MastgObjcTest[code];
      ObjC.api.class_addMethod(TestClass.handle, ObjC.selector(selector), implementation, Memory.allocUtf8String(encoding));
    };

    let app: ObjC.Object;

    beforeAll(() => {
      app = ObjC.classes.MastgObjcTest.alloc().init();
    });

    it("decodes the bridged objects of the methods by their declared types, and their return values as id", async () => {
      const dictionary = ObjC.classes.NSMutableDictionary.dictionary();
      dictionary.setObject_forKey_(nsString("admin"), nsString("user"));
      dictionary.setObject_forKey_(
        ObjC.classes.NSDictionary.dictionaryWithObject_forKey_(ObjC.classes.NSNumber.numberWithInt_(3), nsString("max")),
        nsString("limits"),
      );
      const data = ObjC.classes.NSData.dataWithBytes_length_(Memory.allocUtf8String("frooky"), 6);
      const url = ObjC.classes.NSURL.URLWithString_(nsString("https://mas.owasp.org/MASTG/"));
      const array = ObjC.classes.NSArray.arrayWithObject_(nsString("alpha"));
      const number = ObjC.classes.NSNumber.numberWithLongLong_(int64("9007199254740993"));
      const dictionaryValue = {
        user: { type: "NSString", value: "admin" },
        limits: { type: "NSDictionary", value: { max: { type: "NSNumber", value: 3 } } },
      };

      const string = await eventsOf(appHook("-receiveString:", [["NSString *", "value"]]), () =>
        app.receiveString_(nsString("Welcome OWASP MASCon")),
      );
      const bytes = await eventsOf(appHook("-receiveData:", [["NSData *", "value"]]), () => app.receiveData_(data));
      const big = await eventsOf(appHook("-receiveNumber:", [["NSNumber *", "value"]]), () => app.receiveNumber_(number));
      const items = await eventsOf(appHook("-receiveArray:", [["NSArray *", "value"]]), () => app.receiveArray_(array));
      const info = await eventsOf(appHook("-receiveDictionary:", [["NSDictionary *", "value"]]), () => app.receiveDictionary_(dictionary));
      const link = await eventsOf(appHook("-receiveURL:", [["NSURL *", "value"]]), () => app.receiveURL_(url));

      expect([valuesOf(string), valuesOf(bytes), valuesOf(big), valuesOf(items), valuesOf(info), valuesOf(link)]).toEqual([
        [["Welcome OWASP MASCon"], { type: "NSString", value: "Welcome OWASP MASCon" }],
        [["frooky"], { type: "NSData", value: "frooky" }],
        [["9007199254740993"], { type: "NSNumber", value: "9007199254740993" }],
        [[[{ type: "NSString", value: "alpha" }]], { type: "NSArray", value: [{ type: "NSString", value: "alpha" }] }],
        [[dictionaryValue], { type: "NSDictionary", value: dictionaryValue }],
        [["https://mas.owasp.org/MASTG/"], { type: "NSURL", value: "https://mas.owasp.org/MASTG/" }],
      ]);
    });

    it("decodes C values by the types of the type encoding when the hook declares no params", async () => {
      const int = await eventsOf(appHook("-receiveInt:"), () => app.receiveInt_(2147483647));
      const bool = await eventsOf(appHook("-receiveBool:"), () => app.receiveBool_(true));
      const double = await eventsOf(appHook("-receiveDouble:"), () => app.receiveDouble_(3.25));
      const token = await eventsOf(appHook("+makeToken:"), () => ObjC.classes.MastgObjcTest.makeToken_(8));

      expect([valuesOf(int), valuesOf(bool), valuesOf(double), valuesOf(token)]).toEqual([
        [[2147483647], 2147483647],
        [[true], true],
        [[3.25], 3.25],
        [[8], { type: "NSString", value: "tttttttt" }],
      ]);
      expect([int[0].argsIn![0].type, double[0].argsIn![0].type, token[0].method[0]]).toEqual(["long long", "double", "+"]);
    });

    it("decodes a struct passed by value and the argument after it", async () => {
      const events = await eventsOf(appHook("-receiveRect:label:"), () =>
        app.receiveRect_label_(
          [
            [1, 2],
            [3, 4],
          ],
          nsString("rect"),
        ),
      );

      expect(events[0].argsIn).toEqual([
        { type: "struct CGRect", value: { origin: { x: 1, y: 2 }, size: { width: 3, height: 4 } } },
        { type: "id", value: { type: "NSString", value: "rect" } },
      ]);
      expect(events[0].returnValue).toEqual({ type: "id", value: { type: "NSString", value: "rect: 3.0x4.0" } });
    });

    it("decodes a struct that the method returns in a floating-point register", async () => {
      addAppMethod("echoRatio:", "{Ratio=d}@:{Ratio=d}", "- receiveDouble:");
      const ratio = ["double"] as unknown as NativeFunctionArgumentType;
      const send = new NativeFunction(ObjC.api.objc_msgSend, ratio as NativeFunctionReturnType, ["pointer", "pointer", ratio]) as any;

      const [event] = await eventsOf(objcHook("-echoRatio:"), () => send(instance, ObjC.selector("echoRatio:"), [1.5]), INTERCEPTOR);

      expect([event.argsIn![0].value, event.returnValue!.value]).toEqual([[1.5], [1.5]]);
    });

    it("doesn't decode an argument after a union by value, as its place is unknown", async () => {
      addAppMethod("receiveUnion:flag:", "q@:(Value=iq)B", "- receiveInt:");
      const send = new NativeFunction(ObjC.api.objc_msgSend, "int64", ["pointer", "pointer", "int64", "bool"]);

      const [event] = await eventsOf(objcHook("-receiveUnion:flag:"), () => send(instance, ObjC.selector("receiveUnion:flag:"), 5, 1), INTERCEPTOR);

      expect(event.argsIn!.map(({ value }) => value)).toEqual(["[union Value not decoded]", "[BOOL not decoded]"]);
    });

    it("checks the callerFilter of each hook of a method on its own", async () => {
      const hookNamed = (name: string, callerFilter: ObjcHookDeclaration["hookSettings"]["callerFilter"]) => ({
        ...appHook("-receiveInt:", [["NSInteger", name]]),
        hookSettings: { ...DEFAULT_HOOK_SETTINGS, callerFilter },
      });

      const events = await eventsOf(
        [hookNamed("filtered", { equals: "CoreFoundation" }), hookNamed("every", null)],
        () => app.receiveInt_(1),
        INTERCEPTOR,
      );

      expect(events.map((event) => event.argsIn![0].name)).toEqual(["every"]);
    });

    for (const [name, options] of [["the Interceptor", INTERCEPTOR] as const, ["a swizzle", SWIZZLE] as const]) {
      it(
        `has maxStackFrames frames of the native stack in the event, with ${name}`,
        async () => {
          const hookSettings = { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true, maxStackFrames: 2 };
          const declaration = { ...appHook("-receiveInt:"), hookSettings };

          const [event] = await eventsOf(declaration, () => app.receiveInt_(1), options, IosStackTrace);

          expect(event.stackTrace?.native).toHaveLength(2);
        },
        FIRST_SYMBOL_TIMEOUT_MS,
      );
    }

    it("decodes with decoder: bitmask and base64, and the NSError a method writes into its out parameter", async () => {
      const flags = await eventsOf(
        appHook("-receiveFlags:", [["NSInteger", "flags", { decoder: { bitmask: { READ: 0x1, WRITE: 0x2, SHARE: 0x4 } } }]]),
        () => app.receiveFlags_(5),
      );
      const base64 = await eventsOf(appHook("-receiveBase64:", [["NSString *", "text", { decoder: "base64" }]]), () =>
        app.receiveBase64_(nsString("ZnJvb2t5")),
      );
      const out = Memory.alloc(Process.pointerSize);
      const secret = await eventsOf(appHook("-fillSecret:", [["NSError **", "error", { direction: "out" }]]), () => {
        out.writePointer(NULL);
        app.fillSecret_(out);
      });

      expect([flags[0].argsIn![0].value, base64[0].argsIn![0].value]).toEqual([["READ", "SHARE"], "frooky"]);
      const error = secret[0].argsOut![0].value as { type: string; value: string };
      expect([error.type, error.value.includes("Code=42"), secret[0].returnValue?.value]).toEqual(["NSError", true, false]);
    });

    it("records a subclass's override of a method under the subclass", async () => {
      const child = ObjC.classes.MastgObjcChild.alloc().init();

      const events = await eventsOf(appHook("-receiveString:", [["NSString *", "value"]], "MastgObjcChild"), () =>
        child.receiveString_(nsString("child")),
      );

      expect([events[0].objcClass, ...valuesOf(events)]).toEqual(["MastgObjcChild", ["child"], { type: "NSString", value: "CHILD" }]);
    });

    describe("of classes that extend each other", () => {
      const suffix = Date.now();
      const nameOf = (name: string) => `Frooky${name}${suffix}`;
      const shortName = (name?: string) => name?.replace(/^Frooky|\d+$/g, "");
      type Self = { super: ObjC.Object };
      const step = (implementation: (this: Self, x: number) => number) =>
        ({ "- step:": { retType: "int", argTypes: ["int"], implementation } }) as Record<string, ObjC.MethodSpec<any>>;
      // The bridge deletes a registered class once nothing refers to it any more.
      const registered: ObjC.Object[] = [];
      const register = (name: string, superclass: ObjC.Object, methods: Record<string, ObjC.MethodSpec<any>> = {}) => {
        const objcClass = ObjC.registerClass({ name: nameOf(name), super: superclass, methods });
        registered.push(objcClass);
        return objcClass;
      };
      let objects: Record<string, ObjC.Object>;
      // An iPhone without a jailbreak ends an app that runs code written at runtime.
      const canWriteCode = Process.codeSigningPolicy !== "required";
      const possible = (events: string[]) => events.filter((event) => canWriteCode || !event.startsWith("JumpingLow"));

      beforeAll(() => {
        // `Root` leaves `-step:` to its subclasses, and `Mid` inherits it.
        const Root = register("Root", ObjC.classes.NSObject);
        const Top = register(
          "Top",
          Root,
          step((x) => x + 1),
        );
        const Mid = register("Mid", Top);
        const classes = {
          Top,
          Mid,
          Low: register(
            "Low",
            Mid,
            step((x) => x + 2),
          ),
          CallingLow: register(
            "CallingLow",
            Mid,
            step(function (x) {
              return (this.super.step_(x) as number) * 10;
            }),
          ),
        };
        if (canWriteCode) Object.assign(classes, { JumpingLow: registerJumpingLow(Mid, Top["- step:"].implementation) });
        objects = Object.fromEntries(Object.entries(classes).map(([name, objcClass]) => [name, objcClass.alloc().init()]));
      });

      // Optimized code doesn't return from a method that ends with a call of `super`, but jumps there.
      function registerJumpingLow(superclass: ObjC.Object, superImplementation: NativePointer): ObjC.Object {
        const code = Memory.alloc(Process.pageSize);
        Memory.patchCode(code, 32, (target) => {
          const writer = new Arm64Writer(target, { pc: code });
          writer.putAddRegRegImm("w2", "w2", 5);
          writer.putBranchAddress(superImplementation);
          writer.flush();
        });
        const objcClass = register(
          "JumpingLow",
          superclass,
          step((x) => x),
        );
        objcClass["- step:"].implementation = code;
        return objcClass;
      }

      // The events of one call on each object: the class of the hook file, the class of the object if it is another one, and the returned
      // number.
      async function recordedBy(objcClass: string, method = "-step:", includeSubclasses = false): Promise<string[]> {
        const calls = Object.entries(objects).map(([name, object]) => [name, object.step_(1)]);
        expect(calls).toEqual([["Top", 2], ["Mid", 2], ["Low", 3], ["CallingLow", 20], ...(canWriteCode ? [["JumpingLow", 7]] : [])]);
        const names = new Map(Object.entries(objects).map(([name, object]) => [object.handle.toString(), name]));
        const events = await eventsOf(objcHook(method, { objcClass: nameOf(objcClass), includeSubclasses }), () => {
          for (const object of Object.values(objects)) object.step_(1);
        });
        const recorded = events.map(({ objectId, objcClass, objectClass, returnValue }) => {
          const parts = [shortName(objcClass), objectClass && `on ${shortName(objectClass)}`, `= ${returnValue?.value}`];
          return `${names.get(objectId!)}: ${parts.filter(Boolean).join(" ")}`;
        });
        return [...new Set(recorded)].sort();
      }

      // The calls of the classes with code of their own, for a hook on `named`.
      const below = (named: string) =>
        possible([`CallingLow: ${named} on CallingLow = 20`, `JumpingLow: ${named} on JumpingLow = 7`, `Low: ${named} on Low = 3`]);

      it("name the closest class that a pattern matches, and never the pattern", async () => {
        // Top and JumpingLow, and the classes below Top.
        expect(await recordedBy("*p*", "-step:", true)).toEqual([
          "CallingLow: Top on CallingLow = 20",
          ...possible(["JumpingLow: JumpingLow = 7"]),
          "Low: Top on Low = 3",
          "Mid: Top on Mid = 2",
          "Top: Top = 2",
        ]);
      });

      it("are all that run the code of the named class, its own or the closest one that it inherits", async () => {
        // The first one is the call of `super`.
        expect(await recordedBy("Top")).toEqual(
          possible(["CallingLow: Top on CallingLow = 2", "JumpingLow: Top on JumpingLow = 7", "Mid: Top on Mid = 2", "Top: Top = 2"]),
        );
        expect(await recordedBy("Mid")).toEqual(possible(["CallingLow: Mid on CallingLow = 2", "JumpingLow: Mid on JumpingLow = 7", "Mid: Mid = 2"]));
        expect(await recordedBy("Low")).toEqual(["Low: Low = 3"]);
        expect(await recordedBy("CallingLow")).toEqual(["CallingLow: CallingLow = 20"]);
      });

      it("are also those of the subclasses' own versions with includeSubclasses, and a call of super isn't recorded again", async () => {
        expect(await recordedBy("Top", "-step:", true)).toEqual([...below("Top"), "Mid: Top on Mid = 2", "Top: Top = 2"]);
        expect(await recordedBy("Top", "-st*", true)).toEqual([...below("Top"), "Mid: Top on Mid = 2", "Top: Top = 2"]);
        expect(await recordedBy("Mid", "-step:", true)).toEqual([...below("Mid"), "Mid: Mid = 2"]);
        expect(await recordedBy("Low", "-step:", true)).toEqual(["Low: Low = 3"]);
      });

      it("are one for a class method that calls `super`, and another one if it calls the class method of another class", async () => {
        const ping = (implementation: () => number) =>
          ({ "+ ping": { retType: "int", argTypes: [], implementation } }) as Record<string, ObjC.MethodSpec<any>>;
        const Other = register(
          "PingOther",
          ObjC.classes.NSObject,
          ping(() => 1),
        );
        const Base = register(
          "PingBase",
          ObjC.classes.NSObject,
          ping(() => Number(Other.ping()) + 1),
        );
        const Sub = register(
          "PingSub",
          Base,
          // `this.super` of a class method looks for an instance method, so this calls the code of the superclass as `super` does.
          ping(() => new NativeFunction(Base["+ ping"].implementation, "int", ["pointer", "pointer"])(Sub, ObjC.selector("ping")) + 10),
        );

        const events = await eventsOf(objcHook("+ping", { objcClass: nameOf("Ping*") }), () => Sub.ping());

        const recorded = events.map(({ objcClass, returnValue }) => `${shortName(objcClass)} = ${returnValue?.value}`);
        expect([...new Set(recorded)].sort()).toEqual(["PingOther = 1", "PingSub = 12"]);
      });

      it("are those of every subclass for a method that the named class leaves to them, each once", async () => {
        expect(await recordedBy("Root")).toEqual([...below("Root"), "Mid: Root on Mid = 2", "Top: Root on Top = 2"]);
      });
    });

    describe("of the classes that implement a protocol", () => {
      const suffix = Date.now();
      const nameOf = (name: string) => `Frooky${name}${suffix}`;
      const shortName = (name?: string) => name?.replace(/^Frooky|\d+$/g, "");
      const method = (value: number) => ({ retType: "int", argTypes: [], implementation: () => value }) as ObjC.MethodSpec<any>;
      const registered: ObjC.Object[] = [];
      let objects: ObjC.Object[];

      beforeAll(() => {
        const declared = { retType: "int", argTypes: [] } as ObjC.ProtocolMethodSpec;
        const store = ObjC.registerProtocol({
          name: nameOf("Store"),
          methods: { "- save": declared, "- refresh": { ...declared, optional: true }, "+ limit": declared },
        });
        const register = (name: string, superclass: ObjC.Object, methods: Record<string, ObjC.MethodSpec<any>>, protocols: ObjC.Protocol[] = []) => {
          const objcClass = ObjC.registerClass({ name: nameOf(name), super: superclass, methods, protocols });
          registered.push(objcClass);
          return objcClass;
        };
        const { NSObject } = ObjC.classes;
        const Cache = register("Cache", NSObject, { "- save": method(1), "+ limit": method(10) });
        const TokenCache = register("TokenCache", Cache, {}, [store]);
        register("SecureCache", TokenCache, { "- save": method(2) });
        register("TokenFile", NSObject, { "- save": method(3), "- refresh": method(4), "+ limit": method(20) }, [store]);
        // Has the methods, but doesn't declare the protocol.
        register("OldFile", NSObject, { "- save": method(5), "- refresh": method(6) });
        objects = registered.map((objcClass) => objcClass.alloc().init());
      });

      async function recordedBy(objcClass: string, selector: "save" | "refresh"): Promise<string[]> {
        const events = await eventsOf(objcHook(`-${selector}`, { objcClass }), () => {
          for (const object of objects) if (object.respondsToSelector_(ObjC.selector(selector))) object[selector]();
        });
        const recorded = events.map(({ objcClass, objectClass, returnValue }) =>
          [shortName(objcClass), objectClass && `on ${shortName(objectClass)}`, `= ${returnValue?.value}`].filter(Boolean).join(" "),
        );
        return [...new Set(recorded)].sort();
      }

      it("are all on their objects, also of an inherited method, but not those of other classes", async () => {
        expect(await recordedBy(nameOf("Store"), "save")).toEqual(["Store on SecureCache = 2", "Store on TokenCache = 1", "Store on TokenFile = 3"]);
        expect(await recordedBy(nameOf("Store"), "refresh")).toEqual(["Store on TokenFile = 4"]);
        expect(await recordedBy(nameOf("TokenFile"), "save")).toEqual(["TokenFile = 3"]);
      });

      it("name the class that a class method was called on, without an objectId", async () => {
        const [Cache, TokenCache, SecureCache, TokenFile] = registered;
        const events = await eventsOf(objcHook("+limit", { objcClass: nameOf("Store") }), () => {
          for (const objcClass of [Cache, TokenCache, SecureCache, TokenFile]) objcClass.limit();
        });

        const recorded = events.map(({ objcClass, objectClass, objectId, returnValue }) =>
          [shortName(objcClass), shortName(objectClass), objectId ?? "no object", returnValue?.value].join(", "),
        );
        expect([...new Set(recorded)].sort()).toEqual([
          "Store, SecureCache, no object, 10",
          "Store, TokenCache, no object, 10",
          "Store, TokenFile, no object, 20",
        ]);
      });

      it("don't name the class that has the code, which tells their hooks apart in the records and in the log", async () => {
        const events: ObjcHookEvent[] = [];
        const agent = { addEventToLog: (event: ObjcHookEvent) => events.push(event) } as unknown as AgentContext;
        const manager = new ObjcHookManager(stackTrace, agent);
        const [hooks] = await resultsOf(await manager.resolveHooks([objcHook("-save", { objcClass: nameOf("Store") })]));
        const save = () => objects.forEach((object) => object.save());
        manager.registerHooks(hooks!);
        try {
          const records = hooks!.map((hook) => manager.hookTarget(hook, false) as ObjcHookTarget);
          const named = records.map(({ objcClass, implementingClass }) => `${shortName(objcClass)} ${shortName(implementingClass)}`);
          expect(named.sort()).toEqual(["Store Cache", "Store SecureCache", "Store TokenFile"]);
          expect(new Set(hooks!.map((hook) => manager.describeInstalledHook(hook))).size).toBe(3);
          await untilHooked(save, () => events.length > 0);
        } finally {
          manager.unregisterHooks(hooks!);
        }
        const fields = new Set(events.flatMap((event) => Object.keys(JSON.parse(event.toJsonText(true)))));
        expect([...fields].filter((field) => field.endsWith("Class"))).toEqual(["objcClass", "objectClass"]);
      });

      it("are found by the name of a protocol of iOS, also if iOS has a class of this name", async () => {
        const selector = "URLSession:didReceiveChallenge:completionHandler:";
        const Session = ObjC.registerClass({
          name: nameOf("Session"),
          protocols: [ObjC.protocols.NSURLSessionDelegate],
          methods: { [`- ${selector}`]: { retType: "void", argTypes: ["object", "object", "pointer"], implementation: () => {} } },
        });
        const session = Session.alloc().init();

        const events = await eventsOf(objcHook(`-${selector}`, { objcClass: "NSURLSessionDelegate" }), () =>
          session[`- ${selector}`](NULL, NULL, NULL),
        );

        expect(events.map(({ objcClass, objectClass, method }) => [objcClass, objectClass, method])[0]).toEqual([
          "NSURLSessionDelegate",
          nameOf("Session"),
          `-${selector}`,
        ]);
      });

      it("say in a warning if no class that implements the protocol has the method", async () => {
        const manager = new ObjcHookManager(stackTrace, {} as AgentContext);
        const warnSpy = spyOn(logger, "warn");
        const [hooks] = await resultsOf(await manager.resolveHooks([objcHook("-missing", { objcClass: nameOf("Store") })]));
        const warnings = warnSpy.mock.calls.map(([message]) => message as string);
        warnSpy.mockRestore();

        expect([hooks, warnings]).toEqual([null, [`No class that implements the protocol '${nameOf("Store")}' has -missing`]]);
      });
    });

    it("of a class of iOS whose objects are of a private subclass: by itself if it has its own alloc, else with includeSubclasses", async () => {
      const { NSUUID, UIPasteboard } = ObjC.classes;
      const uuid = NSUUID.UUID();
      const pasteboard = UIPasteboard.pasteboardWithUniqueName();
      const recorded = async (method: string, objcClass: string, object: ObjC.Object, call: () => void, includeSubclasses?: boolean) =>
        (await eventsOf(objcHook(method, { objcClass, includeSubclasses }), call))
          .filter(({ objectId }) => objectId === object.handle.toString())
          .map(({ objcClass, objectClass }) => [objcClass, objectClass]);
      const copy = () => pasteboard.setString_(nsString("secret"));

      expect(await recorded("-UUIDString", "NSUUID", uuid, () => uuid.UUIDString())).toEqual([["NSUUID", "__NSConcreteUUID"]]);
      expect(await recorded("-setString:", "UIPasteboard", pasteboard, copy, true)).toEqual([["UIPasteboard", "_UIConcretePasteboard"]]);
    });

    it("of NSData name the private subclass of the object, whether this or NSData has the code", async () => {
      const data = ObjC.classes.NSData.dataWithBytes_length_(Memory.allocUtf8String("frooky"), 6);
      const privateClass = data.$className;
      const path = `${Process.getTmpDir()}/frooky-data`;
      const recorded = async (method: string, call: () => void) => {
        const events = await eventsOf(objcHook(method, { objcClass: "NSData" }), call);
        const { objcClass, objectClass } = events.find(({ objectId }) => objectId === data.handle.toString())!;
        return [objcClass, objectClass];
      };

      expect(privateClass).toMatch(/^_/);
      expect(await recorded("-length", () => data.length())).toEqual(["NSData", privateClass]);
      expect(await recorded("-writeToFile:atomically:", () => data.writeToFile_atomically_(nsString(path), 1))).toEqual(["NSData", privateClass]);
    });

    it("of an initializer have the class of the object that it was called on, also if it returns another one", async () => {
      const events = await eventsOf(objcHook("-initWithUTF8String:", { objcClass: "NSString" }), () =>
        ObjC.classes.NSString.alloc().initWithUTF8String_(Memory.allocUtf8String("frooky-initializer-text")),
      );

      expect([events[0].objcClass, events[0].objectClass].filter(Boolean).at(-1)).toBe("NSPlaceholderString");
    });
  });

  describe("Apple framework APIs", () => {
    it("decodes NSURL -initWithString: and NSUserDefaults -setObject:forKey:", async () => {
      const urlString = "https://example.org/frooky-objc-unit";
      const defaultsKey = "frookyObjcUnitKey";
      const events = await eventsOf(
        [
          objcHook("-initWithString:", {
            objcClass: "NSURL",
            params: normalizeInputParams([["NSString *", "URLString"]], DEFAULT_DECODER_SETTINGS),
          }),
          objcHook("-setObject:forKey:", { objcClass: "NSUserDefaults" }),
        ],
        () => {
          ObjC.classes.NSURL.alloc().initWithString_(nsString(urlString));
          ObjC.classes.NSUserDefaults.standardUserDefaults().setObject_forKey_(nsString("secret-token"), nsString(defaultsKey));
        },
      );

      const urlEvent = events.find((e) => e.objcClass === "NSURL" && e.argsIn?.[0]?.value === urlString);
      expect(urlEvent?.argsIn?.[0]).toEqual({ type: "NSString *", name: "URLString", value: urlString });
      const defaultsEvent = events.find(
        (e) =>
          e.objcClass === "NSUserDefaults" &&
          Array.isArray(e.argsIn) &&
          (e.argsIn[1]?.value as { value?: string } | undefined)?.value === defaultsKey,
      );
      expect(defaultsEvent?.argsIn?.map((arg) => (arg.value as { value?: string }).value)).toEqual(["secret-token", defaultsKey]);
    });

    it(
      "decodes LAContext -canEvaluatePolicy:error: policy constants and NSError ** out parameter",
      async () => {
        const events = await eventsOf(
          objcHook("-canEvaluatePolicy:error:", {
            objcClass: "LAContext",
            params: normalizeInputParams(
              [
                ["NSInteger", "policy", { decoder: { constant: { deviceOwnerAuthenticationWithBiometrics: 1, deviceOwnerAuthentication: 2 } } }],
                ["NSError **", "error", { direction: "out" }],
              ],
              DEFAULT_DECODER_SETTINGS,
            ),
          }),
          () => {
            const errPtr = Memory.alloc(Process.pointerSize);
            errPtr.writePointer(NULL);
            ObjC.classes.LAContext.alloc().init().canEvaluatePolicy_error_(1, errPtr);
          },
        );

        expect(events[0].argsIn).toEqual([{ type: "NSInteger", name: "policy", value: "deviceOwnerAuthenticationWithBiometrics" }]);
        expect(events[0].argsOut).toHaveLength(1);
      },
      FRAMEWORK_TIMEOUT_MS,
    );
  });

  describe("prepareDetach()", () => {
    // a method of Foundation, in the dyld shared cache, swizzled as the tests force it
    const systemHook = objcHook("+stringWithUTF8String:", { objcClass: "NSString" });
    // the address the method points to, and that of its original implementation, which the bridge gives as a NativeFunction
    const implementationOf = (hook: ObjcHook): string => ObjC.api.method_getImplementation(hook.methodHandle!).strip().toString();
    const originalOf = (hook: ObjcHook): string => hook.address.strip().toString();

    it("points a swizzled system method at its original implementation again", async () => {
      const events: ObjcHookEvent[] = [];
      const manager = new ObjcHookManager(
        stackTrace,
        { addEventToLog: (event: ObjcHookEvent) => events.push(event) } as unknown as AgentContext,
        SWIZZLE,
      );
      const [hooks] = await resultsOf(await manager.resolveHooks([systemHook]));
      const hook = hooks![0];
      expect(manager.registerHooks(hooks!)).toBe(1);
      expect(implementationOf(hook)).not.toBe(originalOf(hook));
      await untilHooked(
        () => nsString("swizzled"),
        () => events.length > 0,
      );

      await manager.prepareDetach();

      expect(implementationOf(hook)).toBe(originalOf(hook));
      const recorded = events.length;
      nsString("restored");
      expect(events).toHaveLength(recorded);
      manager.unregisterHooks(hooks!);
      expect(implementationOf(hook)).toBe(originalOf(hook));
    });

    it("swizzles no method afterwards", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext, SWIZZLE);
      const [hooks] = await resultsOf(await manager.resolveHooks([systemHook]));
      await manager.prepareDetach();
      const warnSpy = spyOn(logger, "warn");

      const installed = manager.registerHooks(hooks!);
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect(installed).toBe(0);
      expect(messages).toEqual(["Failed to hook +[NSString stringWithUTF8String:]: Error: frooky is detaching"]);
      expect(implementationOf(hooks![0])).toBe(originalOf(hooks![0]));
    });

    it("skips a hook whose slice names no parameter, warns once and installs the others", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);
      const [[invalid], [valid]] = (await resultsOf(
        await manager.resolveHooks([
          objcHook("+stringWithUTF8String:", {
            objcClass: "NSString",
            params: normalizeInputParams([["const char *", "bytes", { slice: { length: "nope" } }]], DEFAULT_DECODER_SETTINGS),
          }),
          objcHook("+version"),
        ]),
      )) as ObjcHook[][];
      const warnSpy = spyOn(logger, "warn");
      try {
        expect(manager.registerHooks([invalid, valid])).toBe(1);
        expect(manager.registerHooks([invalid, valid])).toBe(1);
        expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
          "Failed to hook +[NSString stringWithUTF8String:]: Error: 'slice.length: nope' of param 'bytes' names no parameter of the hook",
        ]);
        expect(manager.describeInstalledHook(invalid)).toBeUndefined();
        expect(manager.describeInstalledHook(valid)).toBe(`+[${CLASS_NAME} version]`);
      } finally {
        warnSpy.mockRestore();
        manager.unregisterHooks([invalid, valid]);
      }
    });
  });

  // a method of Foundation, in the dyld shared cache, with a double argument, swizzled as the test forces it
  describe("a swizzled method", () => {
    const VALUE = 0.1;
    const implementationOf = (hook: ObjcHook): string => ObjC.api.method_getImplementation(hook.methodHandle!).strip().toString();

    it("calls the original implementation with the type encoding's signature when params declare another type", async () => {
      const events: ObjcHookEvent[] = [];
      const manager = new ObjcHookManager(
        stackTrace,
        { addEventToLog: (event: ObjcHookEvent) => events.push(event) } as unknown as AgentContext,
        SWIZZLE,
      );
      const params = normalizeInputParams([["int", "value"]], DEFAULT_DECODER_SETTINGS);
      const [hooks, messages] = await resolveWithWarnings(manager, [objcHook("+numberWithDouble:", { objcClass: "NSNumber", params })]);
      const hook = hooks.find((h) => h.objcClass === "NSNumber")!;
      expect([hook.encodedArgTypes, messages.filter((message) => message.startsWith("Param 1"))]).toEqual([
        ["double"],
        [
          `Param 1 'value' of +[NSNumber numberWithDouble:] is declared as 'int', but the method takes 'double', which is passed in a floating-point register: frooky reads it from there and decodes it as 'int'`,
        ],
      ]);
      expect(manager.registerHooks([hook])).toBe(1);
      const results: number[] = [];
      // other threads of the app may call it too, so wait for the event of the test's value
      const ownEvent = () => events.find((event) => event.argsIn?.[0]?.value === doubleBitsAsInt(VALUE));
      try {
        expect(implementationOf(hook)).not.toBe(hook.address.strip().toString());
        await untilHooked(
          () => results.push(ObjC.classes.NSNumber.numberWithDouble_(VALUE).doubleValue()),
          () => ownEvent() !== undefined,
        );
      } finally {
        manager.unregisterHooks([hook]);
      }

      expect(results.length).toBeGreaterThan(0);
      for (const result of results) expect(result).toBe(VALUE);
      expect(ownEvent()!.returnValue!.value).toEqual({ type: "NSNumber", value: VALUE });
      expect(implementationOf(hook)).toBe(hook.address.strip().toString());
    });

    // Methods of Foundation with an NSRange, which other threads may call too.
    const SWIZZLED_CALLS: { method: string; call: () => unknown; result: unknown; args: unknown[] }[] = [
      {
        method: "-stringByReplacingCharactersInRange:withString:",
        call: () => nsString("password=hunter2").stringByReplacingCharactersInRange_withString_([9, 7], nsString("*******")).toString(),
        result: "password=*******",
        args: [
          { location: 9, length: 7 },
          { type: "NSString", value: "*******" },
        ],
      },
      {
        method: "-rangeOfString:",
        call: () => nsString("user=admin;token=abc").rangeOfString_(nsString("token=")).map(Number),
        result: [11, 6],
        args: [{ type: "NSString", value: "token=" }],
      },
    ];
    for (const { method, call, result, args } of SWIZZLED_CALLS) {
      it(`passes the struct of ${method} on and decodes its arguments`, async () => {
        const events: ObjcHookEvent[] = [];
        const agent = { addEventToLog: (event: ObjcHookEvent) => events.push(event) } as unknown as AgentContext;
        const manager = new ObjcHookManager(stackTrace, agent, SWIZZLE);
        const [hooks] = await resolveWithWarnings(manager, [objcHook(method, { objcClass: "NSString" })]);
        expect(manager.registerHooks(hooks)).toBe(1);
        const results: unknown[] = [];
        const argsOf = (event: ObjcHookEvent) => JSON.stringify(event.argsIn!.map((arg) => arg.value));
        try {
          expect(implementationOf(hooks[0])).not.toBe(hooks[0].address.strip().toString());
          await untilHooked(
            () => results.push(call()),
            () => events.some((event) => argsOf(event) === JSON.stringify(args)),
          );
        } finally {
          manager.unregisterHooks(hooks);
        }

        for (const value of results) expect(value).toEqual(result);
      });
    }

    // The type encoding only has the fixed arguments.
    it("passes the variable arguments of a method on, also many, and decodes the fixed ones", async () => {
      const send = (receiver: ObjC.Object, selector: string, first: ObjC.Object, ...rest: [NativeFunctionArgumentType, unknown][]) => {
        const types = ["pointer", "pointer", "pointer", "...", ...rest.map(([type]) => type)];
        const call = new NativeFunction(Module.getGlobalExportByName("objc_msgSend"), "pointer", types as any) as (
          ...args: unknown[]
        ) => NativePointer;
        return new ObjC.Object(call(receiver, ObjC.selector(selector), first, ...rest.map(([, value]) => value)));
      };
      const events: ObjcHookEvent[] = [];
      const agent = { addEventToLog: (event: ObjcHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new ObjcHookManager(stackTrace, agent, SWIZZLE);
      const { NSArray, NSString } = ObjC.classes;
      const methods = [objcHook("+stringWithFormat:", { objcClass: "NSString" }), objcHook("+arrayWithObjects:", { objcClass: "NSArray" })];
      const hooks = (await resultsOf(await manager.resolveHooks(methods))).flat() as ObjcHook[];
      expect(manager.registerHooks(hooks)).toBe(2);
      try {
        for (const hook of hooks) expect(implementationOf(hook)).not.toBe(hook.address.strip().toString());
        const format = nsString("%@ has %lld of %.1f");
        const text = () =>
          send(NSString, "stringWithFormat:", format, ["pointer", nsString("Alice")], ["int64", int64(5_000_000_000)], ["double", 7.5]);
        expect(text().toString()).toBe("Alice has 5000000000 of 7.5");
        // Other threads can call the method too.
        const recorded = () => events.find(({ returnValue }) => (returnValue?.value as { value?: unknown })?.value === "Alice has 5000000000 of 7.5");
        await untilHooked(text, () => recorded() !== undefined);
        expect(recorded()!.argsIn!.map(({ value }) => value)).toEqual([{ type: "NSString", value: "%@ has %lld of %.1f" }]);

        const [first, ...rest] = Array.from({ length: 50 }, (_, i) => nsNumber(i));
        const array = send(
          NSArray,
          "arrayWithObjects:",
          first,
          ...[...rest, NULL].map((object) => ["pointer", object] as [NativeFunctionArgumentType, unknown]),
        );
        expect(Array.from({ length: array.count() }, (_, i) => array.objectAtIndex_(i).intValue())).toEqual(Array.from({ length: 50 }, (_, i) => i));
      } finally {
        manager.unregisterHooks(hooks);
      }
    });

    it("passes the variable arguments of a method of the app on", async () => {
      const events: ObjcHookEvent[] = [];
      const agent = { addEventToLog: (event: ObjcHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new ObjcHookManager(stackTrace, agent, SWIZZLE);
      const [hooks] = (await resultsOf(await manager.resolveHooks([objcHook("-join:", { objcClass: "MastgObjcErrors" })]))) as ObjcHook[][];
      expect(manager.registerHooks(hooks)).toBe(1);
      try {
        const errors = ObjC.classes.MastgObjcErrors.new();
        await untilHooked(
          () => errors.run(),
          () => events.length > 0,
        );
        expect([events[0].argsIn![0].value, events[0].returnValue!.value]).toEqual([
          { type: "NSString", value: "frooky" },
          { type: "NSString", value: "frooky-joins-texts" },
        ]);
      } finally {
        manager.unregisterHooks(hooks);
      }
    });

    it("doesn't claim to hook a method of iOS without a jailbreak if it can't pass its types on", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext, { codeSigningPolicy: "required" });
      const [[hook]] = await resolveWithWarnings(manager, [objcHook("-rangeOfString:", { objcClass: "NSString" })]);
      const warnSpy = spyOn(logger, "warn");
      try {
        expect(manager.registerHooks([{ ...hook, structCallTypes: undefined }])).toBe(0);
        expect(String(warnSpy.mock.calls[0][0])).toMatch(/^Failed to hook -\[NSString rangeOfString:\]: .*without a jailbreak/);
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe("hook mechanism", () => {
    const implementationOf = (hook: ObjcHook): string => ObjC.api.method_getImplementation(hook.methodHandle!).strip().toString();
    const originalOf = (hook: ObjcHook): string => hook.address.strip().toString();

    // Installs `declarations` with `options`, calls `call` until a hook fires, and returns, for each hook, whether its
    // method was swizzled while installed, and the debug messages the install logged
    async function install(
      options: ObjcHookOptions,
      declarations: ObjcHookDeclaration[],
      call: () => void,
    ): Promise<{ swizzled: boolean[]; debug: string[]; events: ObjcHookEvent[] }> {
      const events: ObjcHookEvent[] = [];
      const manager = new ObjcHookManager(
        stackTrace,
        { addEventToLog: (event: ObjcHookEvent) => events.push(event) } as unknown as AgentContext,
        options,
      );
      const hooks = (await resultsOf(await manager.resolveHooks(declarations))).flat() as ObjcHook[];
      const debugSpy = spyOn(logger, "debug");
      const installed = manager.registerHooks(hooks);
      const debug = debugSpy.mock.calls.map(([message]) => message as string);
      debugSpy.mockRestore();
      expect(installed).toBe(hooks.length);
      try {
        const swizzled = hooks.map((hook) => implementationOf(hook) !== originalOf(hook));
        await untilHooked(call, () => events.length > 0);
        return { swizzled, debug, events };
      } finally {
        manager.unregisterHooks(hooks);
        for (const hook of hooks) expect(implementationOf(hook)).toBe(originalOf(hook));
      }
    }

    itWithCModule("hooks a method with the Interceptor where it can patch the implementation", async () => {
      const { swizzled, debug, events } = await install({}, [objcHook("-add:to:")], () => instance.add_to_(2, 3));

      expect(swizzled).toEqual([false]);
      expect(debug).toEqual([`-[${CLASS_NAME} add:to:]: hooked with the Interceptor`]);
      expect(events[0].returnValue!.value).toBe(5);
    });

    // frida-test attaches through frida-server, on a jailbroken device or in the Simulator, where the Interceptor
    // patches the dyld shared cache
    itWithCModule("hooks a method of Foundation with the Interceptor where it can patch the implementation", async () => {
      const { swizzled, debug } = await install({}, [objcHook("+stringWithUTF8String:", { objcClass: "NSString" })], () => nsString("interceptor"));

      expect(swizzled).toEqual([false]);
      expect(debug).toEqual(["+[NSString stringWithUTF8String:]: hooked with the Interceptor"]);
    });

    it("swizzles every method when code signing is required", async () => {
      const { swizzled, debug, events } = await install({ codeSigningPolicy: "required" }, [objcHook("-add:to:")], () => instance.add_to_(2, 3));

      expect(swizzled).toEqual([true]);
      expect(debug).toEqual([`-[${CLASS_NAME} add:to:]: swizzled, as code signing is required, where the Interceptor is unavailable`]);
      expect(events[0].returnValue!.value).toBe(5);
    });

    it("swizzles a method when the Interceptor fails, and the module's other methods without trying it again", async () => {
      const attached: string[] = [];
      const attach = (address: NativePointer): InvocationListener => {
        attached.push(address.strip().toString());
        throw new Error("unable to intercept function");
      };
      const declarations = [objcHook("+stringWithUTF8String:", { objcClass: "NSString" }), objcHook("+stringWithString:", { objcClass: "NSString" })];

      const { swizzled, debug } = await install({ codeSigningPolicy: "optional", attach }, declarations, () =>
        ObjC.classes.NSString.stringWithString_(nsString("fallback")),
      );

      const modules = [ObjC.classes.NSString["+ stringWithUTF8String:"], ObjC.classes.NSString["+ stringWithString:"]].map(
        (method: ObjC.ObjectMethod) => moduleRegistry.findByAddress(method.implementation.strip())?.name,
      );
      expect(modules[1]).toBe(modules[0]);
      expect(swizzled).toEqual(swizzled.map(() => true));
      const modulesOfAttempts = attached.map((address) => moduleRegistry.findByAddress(ptr(address))?.name);
      expect(modulesOfAttempts).toEqual([...new Set(modulesOfAttempts)]);
      expect(debug.filter((message) => /^\+\[NSString \S+\]: /.test(message))).toEqual([
        "+[NSString stringWithUTF8String:]: swizzled, as the Interceptor can't patch its implementation: unable to intercept function",
        `+[NSString stringWithString:]: swizzled, as the Interceptor failed to patch an implementation in ${modules[0]}`,
      ]);
    });

    it("swizzles every method that can be swizzled when swizzling is forced", async () => {
      const { swizzled, debug, events } = await install(SWIZZLE, [objcHook("-add:to:")], () => instance.add_to_(2, 3));

      expect(swizzled).toEqual([true]);
      expect(debug).toEqual([`-[${CLASS_NAME} add:to:]: swizzled, as swizzling is forced`]);
      expect(events[0].returnValue!.value).toBe(5);
    });
  });
});
