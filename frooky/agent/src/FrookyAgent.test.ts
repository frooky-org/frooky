import { FrookyAgent } from "./FrookyAgent";
import { DEFAULT_HOOK_SETTINGS, DEFAULT_BASE_DECODER_SETTINGS } from "./shared/defaultValues";
import type { NativeCallTarget, NativeHookTarget } from "./shared/output/frookyOutput";
import type { Hook } from "./shared/hook/hook";
import { countFilteredCall } from "./shared/hook/hook";
import type { HookManager, LaterHooks } from "./shared/hook/hookManager";
import { normalizeInputParams } from "./shared/input/inputDecodableTypes";
import { hookedAddresses } from "./shared/gum/hookedAddresses";
import { detectUnsafeContext, stackBounds } from "./shared/gum/unsafeContext";
import { nativeHookKind } from "./shared/native/nativeHookKind";
import type { HookProgress } from "./shared/hook/hookDescriptions";
import { unwoundCalls } from "./shared/hook/unwoundCalls";
import type { LookupHandlers } from "./shared/hook/watchLookup";
import { watchLookup } from "./shared/hook/watchLookup";
import type { Readiness } from "./shared/platform";
import { ImmediateReadiness } from "./shared/platform";
import type { PlatformStackTrace } from "./shared/platformStackTrace";
import type { BaseEvent } from "./shared/event/baseEvent";
import type { InputFrookyConfig } from "./shared/input/frookyConfig";
import type { FrookyMetadata } from "./shared/frookyMetadata";
import type { LogLevel } from "./shared/logger";
import { logger } from "./shared/logger";
import { sleepMilliseconds } from "./shared/utils";
import type { HookKindDefinition } from "./shared/hook/hookKind";
import { defineHookKind } from "./shared/hook/hookKind";
import type { InputJavaHookCollection } from "./shared/input/inputJavaHookCollection";
import { isJavaHookCollection } from "./shared/input/inputJavaHookCollection";
import { HookEvent } from "./shared/event/hookEvent";
import { cModuleUnavailableReason } from "./shared/gum/cModule";

async function waitUntil(condition: () => boolean): Promise<void> {
  while (!condition()) await sleepMilliseconds(5);
}

const fakeStackTrace: PlatformStackTrace = { build: () => ({ java: [], native: [] }) };

function fakeHook(overrides: Partial<Hook> = {}): Hook {
  return { hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS, ...overrides };
}

// FrookyAgent only calls resolveHooks()/registerHooks()/unregisterHooks()/prepareDetach() on the platform hook manager
function fakePlatformHookManager(): {
  resolveHooks: Mock;
  registerHooks: Mock;
  unregisterHooks: Mock;
  describeInstalledHook: Mock;
  hookTarget: Mock;
  failedHook: Mock;
  otherHooksOnSameFunction: Mock;
  prepareDetach: Mock;
} {
  return {
    resolveHooks: fn(async (): Promise<Promise<Hook[] | null>[]> => []),
    registerHooks: fn((): number => 0),
    unregisterHooks: fn((): void => {}),
    describeInstalledHook: fn((): string | undefined => undefined),
    hookTarget: fn((): Record<string, unknown> | undefined => undefined),
    failedHook: fn((): { target: Record<string, unknown>; reason: string } | undefined => undefined),
    otherHooksOnSameFunction: fn((): Hook[] => []),
    prepareDetach: fn(async (): Promise<void> => {}),
  };
}

// resolves every normalized hook (a string in these tests) to one fake hook tagged with its name
function fakeResolvingHookManager(): {
  resolveHooks: Mock;
  registerHooks: Mock;
  unregisterHooks: Mock;
  describeInstalledHook: Mock;
  hookTarget: Mock;
  failedHook: Mock;
  otherHooksOnSameFunction: Mock;
  prepareDetach: Mock;
} {
  const manager = fakePlatformHookManager();
  manager.resolveHooks.mockImplementation(async (declarations: string[]) =>
    declarations.map((name) => Promise.resolve([fakeHook({ returns: { type: name } as Hook["returns"] })])),
  );
  manager.registerHooks.mockImplementation((hooks: Hook[]) => hooks.length);
  manager.hookTarget.mockImplementation((hook: Hook) => ({ method: hook.returns?.type }));
  return manager;
}

function resolvedNames(call: unknown[]): string[] {
  return call[0] as string[];
}

function hookNames(call: unknown[]): string[] {
  return (call[0] as Hook[]).map((hook) => hook.returns!.type);
}

function fakeNormalizeCollection(normalizedHooks: unknown[] = []): Mock {
  return fn(() => normalizedHooks);
}

const createdAgents: FrookyAgent[] = [];

type FakeJavaHook = string | { javaClass: string; method: string; classLoader?: string };

function fakeJavaHookKind(normalizeCollection: Mock, manager: HookManager<any, any, any>): HookKindDefinition {
  return defineHookKind<FakeJavaHook, InputJavaHookCollection>({
    kind: "java",
    name: "Java",
    hooksMethods: true,
    isCollection: isJavaHookCollection,
    supportedSettings: {
      maxStackFrames: true,
      nativeStackTrace: false,
      javaStackTrace: true,
      callerFilter: true,
      installEarly: false,
    },
    normalizeCollection: normalizeCollection as unknown as () => FakeJavaHook[],
    createManager: () => manager,
    describeTarget: (hook: FakeJavaHook) => (typeof hook === "string" ? hook : `${hook.javaClass}.${hook.method}`),
    lookupKey: (hook: FakeJavaHook) =>
      typeof hook === "string" ? hook : hook.classLoader ? `${hook.javaClass}@${hook.classLoader}` : hook.javaClass,
    describeLookup: (hook: FakeJavaHook) =>
      typeof hook === "string"
        ? `Java class '${hook}'`
        : `Java class '${hook.javaClass}'${hook.classLoader ? ` from class loader '${hook.classLoader}'` : ""}`,
  });
}

function createAgent(
  normalizeCollection: Mock,
  manager: HookManager<any, any, any>,
  reportProgress?: (progress: HookProgress) => void,
  readiness: Readiness = ImmediateReadiness,
  sendEvents: (events: BaseEvent[]) => void = () => {},
  logLevel: LogLevel = "none",
): { agent: FrookyAgent; manager: HookManager<any, any, any> } {
  const agent = new FrookyAgent({
    platform: "android",
    hookKinds: [fakeJavaHookKind(normalizeCollection, manager), nativeHookKind(fakeStackTrace, "android")],
    stackTrace: fakeStackTrace,
    readiness,
    logLevel, // default "none" keeps the constructor's own logging quiet; tests assert on logger.* directly
    reportProgress,
    sendEvents,
  });
  createdAgents.push(agent);
  return { agent, manager };
}

function makeConfig(overrides: Partial<InputFrookyConfig> = {}): InputFrookyConfig {
  return {
    metadata: { name: "Test Config", platform: "Android" },
    settings: { ...DEFAULT_HOOK_SETTINGS, ...DEFAULT_BASE_DECODER_SETTINGS },
    hookCollections: [{ javaClass: "com.example.Test", hooks: [] }],
    ...overrides,
  };
}

let warnSpy: Mock;
let errorSpy: Mock;
let infoSpy: Mock;

// the per-load summary lines, without the target and parsing info lines
const summaryLogs = () => infoSpy.mock.calls.map((call) => String(call[0])).filter((msg) => /^(Loaded|Updated|Reloaded) /.test(msg));

const LIBC = Process.getModuleByAddress(Module.getGlobalExportByName("atoi")).name;

class TestEvent extends HookEvent {
  readonly kind = "native";

  constructor(readonly label: string) {
    super();
  }

  protected override targetFields(): NativeCallTarget {
    return { module: "libtest.so", symbol: this.label, address: "0x0" };
  }

  override describeTarget(): string {
    return this.label;
  }
}

const canCompileCModule = cModuleUnavailableReason() === undefined;

// A new hook only takes effect once no thread runs a JavaScript callback, so call until it fires.
async function untilHooked(call: () => void, fired: () => boolean): Promise<void> {
  while (!fired()) {
    call();
    await sleepMilliseconds(5);
  }
}

function runOnNewThread(fn: () => void): void {
  const pthreadCreate = new NativeFunction(Module.getGlobalExportByName("pthread_create"), "int", ["pointer", "pointer", "pointer", "pointer"]);
  const pthreadJoin = new NativeFunction(Module.getGlobalExportByName("pthread_join"), "int", ["pointer", "pointer"]);
  const start = new NativeCallback(() => (fn(), NULL), "pointer", ["pointer"]);
  const thread = Memory.alloc(Process.pointerSize);
  expect(pthreadCreate(thread, NULL, start, NULL)).toBe(0);
  pthreadJoin(thread.readPointer(), NULL);
}

type OutputRecord = Record<string, any>;

describe("FrookyAgent", () => {
  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
    errorSpy = spyOn(logger, "error");
    infoSpy = spyOn(logger, "info");
  });

  afterEach(async () => {
    await Promise.all(createdAgents.splice(0).map((agent) => agent.prepareDetach()));
    warnSpy.mockRestore();
    errorSpy.mockRestore();
    infoSpy.mockRestore();
  });

  describe("updateFrookyConfig()", () => {
    it("calls readiness.holdBack() once hook managers are created, unless the app isn't held back", () => {
      const manager = fakePlatformHookManager() as unknown as HookManager<any, any, any>;
      const calls: unknown[][] = [];
      const createAgentWith = (holdBackApp?: boolean) => {
        const agent = new FrookyAgent({
          platform: "android",
          hookKinds: [fakeJavaHookKind(fakeNormalizeCollection(), manager)],
          stackTrace: fakeStackTrace,
          readiness: {
            promise: Promise.resolve(),
            isReady: true,
            holdBack: (created) => calls.push([created, created.hookManager("java")]),
          },
          holdBackApp,
          logLevel: "none",
        });
        createdAgents.push(agent);
        return agent;
      };

      createAgentWith(false);
      expect(calls).toEqual([]);
      const agent = createAgentWith();
      expect(calls).toEqual([[agent, manager]]);
    });

    it("resets the settings a kind doesn't support before resolving, without a warning", async () => {
      const rawManager = fakeResolvingHookManager();
      const hooks = [
        {
          javaClass: "com.example.Foo",
          method: "bar",
          hookSettings: { ...DEFAULT_HOOK_SETTINGS, installEarly: true, nativeStackTrace: true, javaStackTrace: true },
        },
        {
          javaClass: "com.example.Foo",
          method: "baz",
          hookSettings: { ...DEFAULT_HOOK_SETTINGS, installEarly: true, nativeStackTrace: true },
        },
      ];
      const { agent } = createAgent(fakeNormalizeCollection(hooks), rawManager as unknown as HookManager<any, any, any>);

      await agent.updateFrookyConfig(makeConfig(), "/tmp/hooks.yaml");

      expect(warnSpy).not.toHaveBeenCalled();
      const resolved = rawManager.resolveHooks.mock.calls[0][0] as typeof hooks;
      expect(resolved.map((hook) => hook.hookSettings)).toEqual([
        { ...DEFAULT_HOOK_SETTINGS, installEarly: false, nativeStackTrace: false, javaStackTrace: true },
        { ...DEFAULT_HOOK_SETTINGS, installEarly: false, nativeStackTrace: false },
      ]);
    });

    it("takes the settings at the top of the hook file over the defaults", async () => {
      const normalizeCollection = fakeNormalizeCollection();
      const { agent } = createAgent(normalizeCollection, fakePlatformHookManager() as unknown as HookManager<any, any, any>);

      await agent.updateFrookyConfig(makeConfig({ settings: { maxStackFrames: 6, byteFormat: "hex", maxItems: 7 } }));

      expect(normalizeCollection.mock.calls[0][1]).toEqual({
        hookSettings: { ...DEFAULT_HOOK_SETTINGS, maxStackFrames: 6 },
        decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS, byteFormat: "hex", maxItems: 7 },
      });
    });

    it("warns when the declared platform does not match the agent's platform", async () => {
      const rawManager = fakePlatformHookManager();
      const { agent } = createAgent(fakeNormalizeCollection(), rawManager as unknown as HookManager<any, any, any>);

      await agent.updateFrookyConfig(makeConfig({ metadata: { name: "iOS Config", platform: "iOS" } }));

      expect(warnSpy).toHaveBeenCalledWith(
        "The platform declared in the frooky configuration does not match the actual platform (Android). Not all hooks may be valid.",
      );
    });

    it("warns about hook collections of a kind the platform has no hooks for", async () => {
      const rawManager = fakePlatformHookManager();
      const { agent } = createAgent(fakeNormalizeCollection(), rawManager as unknown as HookManager<any, any, any>);

      await agent.updateFrookyConfig(
        makeConfig({
          hookCollections: [
            { objcClass: "NSUserDefaults", hooks: ["setObject:forKey:"] },
            { swiftType: "MastgTest", hooks: ["run"] },
          ],
        }),
      );

      expect(warnSpy).toHaveBeenCalledWith("Skipping the Objective-C hook collections of Test Config: Android has no Objective-C hooks");
      expect(warnSpy).toHaveBeenCalledWith("Skipping the Swift hook collections of Test Config: Android has no Swift hooks");
    });

    it("registers exactly the hook collections that resolved successfully and reports their count", async () => {
      const hookA = fakeHook();
      const rawManager = fakePlatformHookManager();
      rawManager.resolveHooks.mockResolvedValue([Promise.resolve([hookA]), Promise.resolve(null)]);
      rawManager.registerHooks.mockReturnValue(1);
      const { agent } = createAgent(
        fakeNormalizeCollection(["normalized-hook-a", "normalized-hook-b"]),
        rawManager as unknown as HookManager<any, any, any>,
      );

      await agent.updateFrookyConfig(makeConfig());

      expect(rawManager.registerHooks).toHaveBeenCalledTimes(1);
      expect(rawManager.registerHooks).toHaveBeenCalledWith([hookA], "Test Config");
      expect(infoSpy).toHaveBeenCalledWith("Loaded Test Config: 2 new; hooked 1 method, 1 not found");
    });

    it("warns once per hook file about installed hooks that can't record a call on this device", async () => {
      const rawManager = fakeResolvingHookManager();
      const hookNamed = (name: string) => fakeHook({ returns: { type: name } as Hook["returns"] });
      // The app calls only the second overload.
      rawManager.resolveHooks.mockImplementation(async (names: string[]) =>
        names.map((name) => Promise.resolve(name === "overloaded" ? [hookNamed(name), hookNamed(name)] : [hookNamed(name)])),
      );
      rawManager.describeInstalledHook.mockImplementation((hook: Hook) => hook.returns!.type);
      const agent = new FrookyAgent({
        platform: "android",
        hookKinds: [
          fakeJavaHookKind(
            fakeNormalizeCollection(["a", "b", "c", "d", "e", "f", "seen", "overloaded"]),
            rawManager as unknown as HookManager<any, any, any>,
          ),
        ],
        stackTrace: fakeStackTrace,
        logLevel: "none",
        unrecordableHooks: (hooks) => hooks.filter((hook, i) => hook.returns!.type !== "seen" && i !== hooks.length - 1),
      });
      createdAgents.push(agent);

      await agent.updateFrookyConfig(makeConfig());
      await waitUntil(() => warnSpy.mock.calls.length > 0);

      expect(warnSpy.mock.calls).toHaveLength(1);
      expect(warnSpy.mock.calls[0][0]).toMatch(/^6 hooked functions of Test Config can't record anything \(a, b, c, d, e, \.\.\.\)\. No binary/);
    });

    it("warns once per reason about installed hooks that miss calls on this device", async () => {
      const rawManager = fakeResolvingHookManager();
      rawManager.resolveHooks.mockImplementation(async (names: string[]) =>
        names.map((name) => Promise.resolve([fakeHook({ returns: { type: name } as Hook["returns"] })])),
      );
      rawManager.describeInstalledHook.mockImplementation((hook: Hook) => hook.returns!.type);
      const kind = fakeJavaHookKind(fakeNormalizeCollection(["a", "b", "c", "d"]), rawManager as unknown as HookManager<any, any, any>);
      const reasons: Record<string, string> = { a: "one reason", b: "one reason", c: "another reason" };
      const agent = new FrookyAgent({
        platform: "android",
        hookKinds: [kind],
        stackTrace: fakeStackTrace,
        logLevel: "none",
        unrecordableHooks: () => [],
        missedCalls: (hook) => reasons[hook.returns!.type],
      });
      createdAgents.push(agent);

      await agent.updateFrookyConfig(makeConfig());
      await waitUntil(() => warnSpy.mock.calls.length > 1);

      expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
        "Some calls of 2 hooked functions of Test Config aren't recorded (a, b): one reason.",
        "Some calls of 1 hooked function of Test Config aren't recorded (c): another reason.",
      ]);
    });

    it("logs an error and does not throw when the hook manager's resolveHooks() rejects", async () => {
      const rawManager = fakePlatformHookManager();
      rawManager.resolveHooks.mockRejectedValue(new Error("boom"));
      const { agent } = createAgent(fakeNormalizeCollection(["normalized-hook"]), rawManager as unknown as HookManager<any, any, any>);

      await expect(agent.updateFrookyConfig(makeConfig())).resolves.toBeUndefined();

      expect(errorSpy).toHaveBeenCalledWith("Error while resolving java hooks of Test Config: Error: boom");
      expect(rawManager.registerHooks).not.toHaveBeenCalled();
    });

    it("reports every hook as not found when no hook collection resolves", async () => {
      const rawManager = fakePlatformHookManager();
      rawManager.resolveHooks.mockResolvedValue([Promise.resolve(null)]);
      const { agent } = createAgent(fakeNormalizeCollection(["normalized-hook"]), rawManager as unknown as HookManager<any, any, any>);

      await agent.updateFrookyConfig(makeConfig());

      expect(rawManager.registerHooks).not.toHaveBeenCalled();
      expect(infoSpy).toHaveBeenCalledWith("Loaded Test Config: 1 new; hooked nothing, 1 not found");
    });
  });

  describe("loadFrookyConfigs()", () => {
    it("logs an error for a config whose hook manager throws synchronously, and still loads the remaining configs", async () => {
      const rawManager = fakePlatformHookManager();
      // a resolveHooks() that throws (instead of rejecting) only fails its own config
      rawManager.resolveHooks.mockImplementationOnce(() => {
        throw new Error("synchronous boom");
      });
      rawManager.resolveHooks.mockResolvedValueOnce([]);
      const { agent } = createAgent(fakeNormalizeCollection(["normalized-hook"]), rawManager as unknown as HookManager<any, any, any>);

      await agent.loadFrookyConfigs([makeConfig({ metadata: { name: "Broken" } }), makeConfig({ metadata: { name: "Healthy" } })]);

      expect(rawManager.resolveHooks).toHaveBeenCalledTimes(2);
      expect(errorSpy).toHaveBeenCalledWith("Error while resolving java hooks of Broken: Error: synchronous boom");
    });
  });

  describe("updateFrookyConfig() with a config id (reload)", () => {
    function setup(...hookSets: string[][]) {
      const rawManager = fakeResolvingHookManager();
      const normalizeCollection = fakeNormalizeCollection();
      for (const hooks of hookSets) {
        normalizeCollection.mockReturnValueOnce(hooks);
      }
      const { agent } = createAgent(normalizeCollection, rawManager as unknown as HookManager<any, any, any>);
      return { agent, rawManager };
    }

    it("does not resolve or touch any hook when the reloaded config is unchanged", async () => {
      const { agent, rawManager } = setup(["a", "b"], ["b", "a"]);

      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");
      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");

      expect(rawManager.resolveHooks).toHaveBeenCalledTimes(1);
      expect(rawManager.unregisterHooks).not.toHaveBeenCalled();
    });

    it("only resolves added hooks and only unregisters removed ones", async () => {
      const { agent, rawManager } = setup(["a", "b"], ["b", "c"]);

      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");
      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");

      expect(rawManager.resolveHooks).toHaveBeenCalledTimes(2);
      expect(resolvedNames(rawManager.resolveHooks.mock.calls[1])).toEqual(["c"]);
      expect(rawManager.unregisterHooks).toHaveBeenCalledTimes(1);
      expect(hookNames(rawManager.unregisterHooks.mock.calls[0])).toEqual(["a"]);
    });

    it("resolves and installs an identical declaration only once per config", async () => {
      const { agent, rawManager } = setup(["a", "a"]);

      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");

      expect(rawManager.resolveHooks).toHaveBeenCalledTimes(1);
      expect(resolvedNames(rawManager.resolveHooks.mock.calls[0])).toEqual(["a"]);
      expect(rawManager.registerHooks).toHaveBeenCalledTimes(1);
    });

    it("installs a declaration once per config that declares it, and removing it from one config keeps the other's", async () => {
      const { agent, rawManager } = setup(["a"], ["a"], []);

      await agent.updateFrookyConfig(makeConfig(), "first.yaml");
      await agent.updateFrookyConfig(makeConfig(), "second.yaml");
      await agent.updateFrookyConfig(makeConfig(), "second.yaml");

      expect(rawManager.registerHooks).toHaveBeenCalledTimes(2);
      const [firstHooks, secondHooks] = rawManager.registerHooks.mock.calls.map((call) => call[0]);
      expect(firstHooks).not.toBe(secondHooks);
      expect(rawManager.unregisterHooks).toHaveBeenCalledTimes(1);
      expect(rawManager.unregisterHooks.mock.calls[0][0]).toBe(secondHooks);
    });

    it("treats configs with different ids independently", async () => {
      const { agent, rawManager } = setup(["a"], ["b"]);

      await agent.updateFrookyConfig(makeConfig(), "first.yaml");
      await agent.updateFrookyConfig(makeConfig(), "second.yaml");

      expect(rawManager.resolveHooks).toHaveBeenCalledTimes(2);
      expect(rawManager.unregisterHooks).not.toHaveBeenCalled();
    });

    it("never keeps a hook that was removed while it was still resolving", async () => {
      const { agent, rawManager } = setup(["slow"], []);
      let resolveSlow: (hooks: Hook[]) => void = () => {};
      rawManager.resolveHooks.mockImplementationOnce(async () => [new Promise<Hook[]>((resolve) => (resolveSlow = resolve))]);

      const firstLoad = agent.updateFrookyConfig(makeConfig(), "hooks.yaml");
      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");
      const hooks = [fakeHook()];
      resolveSlow(hooks);
      await firstLoad;

      expect(rawManager.registerHooks).not.toHaveBeenCalled();
      // native hooks are installed while their module loads, before resolveHooks() resolves
      expect(rawManager.unregisterHooks).toHaveBeenCalledWith(hooks);
    });

    it("does not retry unchanged hooks that were not found in the previous version", async () => {
      const { agent, rawManager } = setup(["a", "b"], ["a", "c"]);
      rawManager.resolveHooks.mockResolvedValueOnce([Promise.resolve(null), Promise.resolve([fakeHook()])]);

      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");
      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");

      expect(rawManager.resolveHooks).toHaveBeenCalledTimes(2);
      expect(resolvedNames(rawManager.resolveHooks.mock.calls[1])).toEqual(["c"]);
    });

    it("retries only the hooks that were not found when asked to, leaving installed ones in place", async () => {
      const { agent, rawManager } = setup(["a", "b"], ["a", "b"]);
      rawManager.resolveHooks.mockResolvedValueOnce([Promise.resolve(null), Promise.resolve([fakeHook()])]);

      await agent.updateFrookyConfig(makeConfig(), "/tmp/hooks.yaml");
      await agent.updateFrookyConfig(makeConfig(), "/tmp/hooks.yaml", true);

      expect(rawManager.resolveHooks).toHaveBeenCalledTimes(2);
      expect(resolvedNames(rawManager.resolveHooks.mock.calls[1])).toEqual(["a"]);
      expect(rawManager.unregisterHooks).not.toHaveBeenCalled();
      expect(summaryLogs()[1]).toBe("Reloaded hooks.yaml: 1 retried, 1 unchanged; hooked 1 method");
    });

    it("stops the lookups of a declaration it retries before resolving it again", async () => {
      const { agent, rawManager } = setup(["a"], ["a"]);
      const cancelled: string[] = [];
      rawManager.resolveHooks.mockImplementationOnce(async (_declarations: unknown[], _source: string, laterHooks: LaterHooks<Hook[]>) => {
        laterHooks.onRemoved(0, () => cancelled.push("first lookup"));
        return [Promise.resolve(null)];
      });

      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");
      expect(cancelled).toEqual([]);
      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml", true);

      expect(cancelled).toEqual(["first lookup"]);
      expect(rawManager.resolveHooks).toHaveBeenCalledTimes(2);
    });

    it("logs one summary line per load", async () => {
      const { agent } = setup(["a", "b"], ["b", "c"]);

      await agent.updateFrookyConfig(makeConfig(), "/tmp/hooks.yaml");
      await agent.updateFrookyConfig(makeConfig(), "/tmp/hooks.yaml");

      expect(summaryLogs()).toEqual([
        "Loaded hooks.yaml: 2 new; hooked 2 methods",
        "Updated hooks.yaml: 1 new, 1 removed, 1 unchanged; hooked 1 method",
      ]);
    });

    it("counts a changed declaration of the same method as updated", async () => {
      const rawManager = fakeResolvingHookManager();
      const normalizeCollection = fakeNormalizeCollection();
      const before = { javaClass: "com.example.Foo", method: "bar" };
      const after = { javaClass: "com.example.Foo", method: "bar", params: normalizeInputParams(["int"]) };
      const other = { javaClass: "com.example.Foo", method: "baz" };
      normalizeCollection.mockReturnValueOnce([before, other]);
      normalizeCollection.mockReturnValueOnce([after]);
      const { agent } = createAgent(normalizeCollection, rawManager as unknown as HookManager<any, any, any>);

      await agent.updateFrookyConfig(makeConfig(), "/tmp/hooks.yaml");
      await agent.updateFrookyConfig(makeConfig(), "/tmp/hooks.yaml");

      expect(summaryLogs()[1]).toBe("Updated hooks.yaml: 1 updated, 1 removed; hooked 1 method");
    });
  });

  describe("hook progress", () => {
    const hookA1 = { javaClass: "com.example.A", method: "one" };
    const hookA2 = { javaClass: "com.example.A", method: "two" };
    const hookB = { javaClass: "com.example.B", method: "three" };

    // never resolves, so class A stays resolving instead of waiting
    const notReady: Readiness = { promise: new Promise<void>(() => {}), isReady: false };

    function controlledReadiness(): { readiness: Readiness; markReady: () => void } {
      let ready = false;
      let markReady: () => void = () => {};
      const promise = new Promise<void>((resolve) => {
        markReady = () => {
          ready = true;
          resolve();
        };
      });
      return {
        readiness: {
          promise,
          get isReady() {
            return ready;
          },
        },
        markReady: () => markReady(),
      };
    }

    // finds class B right away; class A isn't loaded at targetReady and waits until the returned function is called
    function setupWithPendingClass(reportProgress?: (progress: HookProgress) => void, readiness: Readiness = ImmediateReadiness) {
      const rawManager = fakeResolvingHookManager();
      let resolveClassA: (hooks: Hook[] | null) => void = () => {};
      const classA = new Promise<Hook[] | null>((resolve) => (resolveClassA = resolve));
      const classALookup = readiness.promise.then(() => ({ waiting: classA }));
      rawManager.resolveHooks.mockImplementationOnce(async () => [classALookup, classALookup, [fakeHook()]]);
      const normalizeCollection = fakeNormalizeCollection([hookA1, hookA2, hookB]);
      const { agent } = createAgent(normalizeCollection, rawManager as unknown as HookManager<any, any, any>, reportProgress, readiness);
      return { agent, rawManager, normalizeCollection, resolveClassA: (hooks: Hook[] | null) => resolveClassA(hooks) };
    }

    it("starts ready with ImmediateReadiness and marks unsafeContext before-ready until a pending readiness resolves", async () => {
      const { agent: immediateAgent } = createAgent(fakeNormalizeCollection(), fakePlatformHookManager() as unknown as HookManager<any, any, any>);
      expect(immediateAgent.isTargetReady).toBe(true);
      expect(detectUnsafeContext()).toBeUndefined();

      const { readiness, markReady } = controlledReadiness();
      const { agent: pendingAgent } = createAgent(
        fakeNormalizeCollection(),
        fakePlatformHookManager() as unknown as HookManager<any, any, any>,
        undefined,
        readiness,
      );
      expect(pendingAgent.isTargetReady).toBe(false);
      expect(detectUnsafeContext()).toBe("before-ready");

      markReady();
      await pendingAgent.whenTargetReadyHandled();
      expect(pendingAgent.isTargetReady).toBe(true);
      expect(detectUnsafeContext()).toBeUndefined();
    });

    it("reports a class that isn't loaded once the lookups at targetReady have run as waiting, and installs its hooks when it loads", async () => {
      const { agent, rawManager, resolveClassA } = setupWithPendingClass();

      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");

      expect(agent.hookProgress()).toEqual({ hooked: 1, resolving: 0, waiting: 1, notFound: 0, skipped: 0 });
      expect(infoSpy).toHaveBeenCalledWith("Java class 'com.example.A' isn't loaded yet. Its hooks are installed when it loads.");
      expect(infoSpy).toHaveBeenCalledWith("Loaded hooks.yaml: 3 new; hooked 1 method, 2 waiting");

      resolveClassA([fakeHook()]);
      await waitUntil(() => agent.hookProgress().waiting === 0);

      expect(agent.hookProgress()).toEqual({ hooked: 3, resolving: 0, waiting: 0, notFound: 0, skipped: 0 });
      expect(rawManager.registerHooks).toHaveBeenCalledTimes(3);
    });

    it("reports targetReady as handled once the hooks that waited for it are installed, also while a class is waiting", async () => {
      const { readiness, markReady } = controlledReadiness();
      const { agent, rawManager } = setupWithPendingClass(undefined, readiness);
      // hook B is found right away and installed at targetReady
      rawManager.resolveHooks.mockReset();
      rawManager.resolveHooks.mockImplementationOnce(async () => {
        const classALookup = readiness.promise.then(() => ({ waiting: new Promise<Hook[] | null>(() => {}) }));
        return [classALookup, classALookup, readiness.promise.then(() => [fakeHook()])];
      });
      await agent.loadFrookyConfigs([makeConfig()], ["hooks.yaml"]);
      let handled = false;
      void agent.whenTargetReadyHandled().then(() => (handled = true));

      await new Promise((r) => setTimeout(r, 50));
      expect(handled).toBe(false);
      expect(agent.hookProgress().hooked).toBe(0);

      markReady();
      await agent.whenTargetReadyHandled();

      expect(handled).toBe(true);
      expect(agent.hookProgress().hooked).toBe(1);
    });

    it("lists every declaration with its state and the events, filtered calls and decode time of its hooks", async () => {
      const { agent, rawManager } = setupWithPendingClass();
      await agent.updateFrookyConfig(makeConfig(), "/tmp/hooks.yaml");
      const [installedHook] = rawManager.registerHooks.mock.calls[0][0] as Hook[];
      agent.addEventToLog(new TestEvent("event"), installedHook);
      agent.addEventToLog(new TestEvent("event"), installedHook);
      countFilteredCall(installedHook);

      expect(agent.hookStatistics()).toEqual([
        {
          config: "hooks.yaml",
          target: "com.example.A.one",
          declaration: "com.example.A.one",
          state: "waiting",
          waitsFor: "Java class 'com.example.A'",
          overloads: 0,
          events: 0,
          filtered: 0,
          alsoHookedBy: [],
        },
        {
          config: "hooks.yaml",
          target: "com.example.A.two",
          declaration: "com.example.A.two",
          state: "waiting",
          waitsFor: "Java class 'com.example.A'",
          overloads: 0,
          events: 0,
          filtered: 0,
          alsoHookedBy: [],
        },
        {
          config: "hooks.yaml",
          target: "com.example.B.three",
          declaration: "com.example.B.three",
          state: "installed",
          waitsFor: "Java class 'com.example.B'",
          overloads: 1,
          events: 2,
          filtered: 1,
          alsoHookedBy: [],
        },
      ]);
    });

    it("lists the methods of an installed declaration as its hook manager names them", async () => {
      const { agent, rawManager } = setupWithPendingClass();
      await agent.updateFrookyConfig(makeConfig(), "/tmp/hooks.yaml");
      rawManager.describeInstalledHook.mockReturnValue("com.example.B$Impl.three");

      expect(agent.hookStatistics().map(({ target, declaration }) => [target, declaration])).toEqual([
        ["com.example.A.one", "com.example.A.one"],
        ["com.example.A.two", "com.example.A.two"],
        ["com.example.B$Impl.three", "com.example.B.three"],
      ]);
    });

    it("records the hooks a declaration installs later without registering them again, and unhooks them once removed", async () => {
      const rawManager = fakeResolvingHookManager();
      let later: LaterHooks<Hook[]> | undefined;
      rawManager.resolveHooks.mockImplementationOnce(async (_declarations: unknown[], _source: string, laterHooks: LaterHooks<Hook[]>) => {
        later = laterHooks;
        return [[fakeHook()]];
      });
      const normalizeCollection = fakeNormalizeCollection([hookA1]);
      const { agent } = createAgent(normalizeCollection, rawManager as unknown as HookManager<any, any, any>);
      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");
      expect(rawManager.registerHooks).toHaveBeenCalledTimes(1);

      expect(later!.wanted(0)).toBe(true);
      const lateHook = fakeHook();
      later!.installed(0, [lateHook]);
      expect(rawManager.registerHooks).toHaveBeenCalledTimes(1);
      expect(agent.hookProgress().hooked).toBe(2);
      expect(agent.hookStatistics().map(({ state, overloads }) => [state, overloads])).toEqual([["installed", 2]]);

      normalizeCollection.mockReturnValueOnce([]);
      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");
      expect(rawManager.unregisterHooks.mock.calls[0][0] as Hook[]).toContain(lateHook);
      const tooLate = [fakeHook()];
      expect(later!.wanted(0)).toBe(false);
      later!.installed(0, tooLate);
      expect(rawManager.unregisterHooks).toHaveBeenCalledWith(tooLate);
      expect(agent.hookProgress().hooked).toBe(0);
    });

    for (const [what, more] of [
      ["with more hooks", [fakeHook()]],
      ["without more hooks", null],
    ] as const) {
      it(`counts a declaration as resolving until the hooks that a manager installs first are followed by a result ${what}`, async () => {
        const rawManager = fakeResolvingHookManager();
        const first = fakeHook();
        let settle: (hooks: readonly Hook[] | null) => void = () => {};
        rawManager.resolveHooks.mockImplementationOnce(async (_declarations: unknown[], _source: string, laterHooks: LaterHooks<Hook[]>) => {
          laterHooks.installed(0, [first], 1);
          return [new Promise((resolve) => (settle = resolve))];
        });
        const normalizeCollection = fakeNormalizeCollection([hookA1]);
        const { agent } = createAgent(normalizeCollection, rawManager as unknown as HookManager<any, any, any>);
        const loaded = agent.updateFrookyConfig(makeConfig(), "hooks.yaml");
        await waitUntil(() => agent.hookProgress().hooked > 0);
        expect(agent.hookProgress()).toEqual({ hooked: 1, resolving: 1, waiting: 0, notFound: 0, skipped: 0 });

        settle(more);
        await loaded;
        expect(agent.hookProgress()).toEqual({ hooked: more ? 2 : 1, resolving: 0, waiting: 0, notFound: 0, skipped: 0 });

        normalizeCollection.mockReturnValueOnce([]);
        await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");
        expect(rawManager.unregisterHooks.mock.calls.flatMap(([hooks]) => hooks as Hook[])).toEqual([first, ...(more ?? [])]);
      });
    }

    it("says what a hook waits for if it isn't the class of the hook file", async () => {
      const rawManager = fakeResolvingHookManager();
      rawManager.resolveHooks.mockImplementationOnce(async () => [
        Promise.resolve({ waiting: new Promise(() => {}), waitsFor: "An implementation of 'com.example.A.one'" }),
      ]);
      const infoSpy = spyOn(logger, "info");
      try {
        const { agent } = createAgent(fakeNormalizeCollection([hookA1]), rawManager as unknown as HookManager<any, any, any>);
        await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");

        expect(infoSpy.mock.calls.map(([message]) => String(message))).toContain(
          "An implementation of 'com.example.A.one' isn't loaded yet. Its hooks are installed when it loads.",
        );
        expect(agent.hookSummary().map(({ state, waitsFor }) => [state, waitsFor])).toEqual([
          ["waiting", "An implementation of 'com.example.A.one'"],
        ]);
      } finally {
        infoSpy.mockRestore();
      }
    });

    it("cancels a watchLookup subscription when its declaration is removed while waiting", async () => {
      const rawManager = fakeResolvingHookManager();
      let handlers!: LookupHandlers<string>;
      let stopped = 0;
      rawManager.resolveHooks.mockImplementationOnce(async (declarations: unknown[], source: string, laterHooks: LaterHooks<Hook[]>) =>
        watchLookup<string, Hook>({
          indices: declarations.map((_, i) => i),
          keepMatching: () => false,
          findNow: () => null,
          hooksFor: (_i, name) => [fakeHook({ returns: { type: name } as Hook["returns"] })],
          install: (hooks) => rawManager.registerHooks(hooks, source) as number,
          installFirstLate: true,
          laterHooks,
          subscribe: (registered) => {
            handlers = registered;
            handlers.markWaiting();
            return () => {
              stopped++;
            };
          },
        }),
      );
      const normalizeCollection = fakeNormalizeCollection([hookA1]);
      const { agent } = createAgent(normalizeCollection, rawManager as unknown as HookManager<any, any, any>);
      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");
      expect(agent.hookProgress()).toEqual({ hooked: 0, resolving: 0, waiting: 1, notFound: 0, skipped: 0 });

      normalizeCollection.mockReturnValueOnce([]);
      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");

      expect(stopped).toBe(1);
      expect(agent.hookProgress()).toEqual({ hooked: 0, resolving: 0, waiting: 0, notFound: 0, skipped: 0 });
      expect(rawManager.registerHooks).not.toHaveBeenCalled();
    });

    it("installs each late pattern match once through watchLookup and unregisters all matches on removal", async () => {
      const rawManager = fakeResolvingHookManager();
      let handlers!: LookupHandlers<string>;
      let stopped = 0;
      rawManager.resolveHooks.mockImplementationOnce(async (declarations: unknown[], source: string, laterHooks: LaterHooks<Hook[]>) =>
        watchLookup<string, Hook>({
          indices: declarations.map((_, i) => i),
          keepMatching: () => true,
          findNow: () => "First",
          hooksFor: (_i, name) => [fakeHook({ returns: { type: name } as Hook["returns"] })],
          install: (hooks) => rawManager.registerHooks(hooks, source) as number,
          laterHooks,
          subscribe: (registered) => {
            handlers = registered;
            return () => {
              stopped++;
            };
          },
        }),
      );
      const normalizeCollection = fakeNormalizeCollection([{ javaClass: "com.example.*", method: "one" }]);
      const { agent } = createAgent(normalizeCollection, rawManager as unknown as HookManager<any, any, any>);
      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");
      expect(rawManager.registerHooks).toHaveBeenCalledTimes(1);
      expect(agent.hookProgress().hooked).toBe(1);

      handlers.onFound("Second");
      expect(rawManager.registerHooks).toHaveBeenCalledTimes(2);
      expect(agent.hookProgress().hooked).toBe(2);

      normalizeCollection.mockReturnValueOnce([]);
      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");
      expect(stopped).toBe(1);
      expect(hookNames(rawManager.unregisterHooks.mock.calls[0])).toEqual(["First", "Second"]);
      expect(agent.hookProgress().hooked).toBe(0);
    });

    it("stops the lookups of a declaration once it is removed, right away if it is removed already", async () => {
      const rawManager = fakeResolvingHookManager();
      const cancelled: string[] = [];
      let later: LaterHooks<Hook[]> | undefined;
      rawManager.resolveHooks.mockImplementationOnce(async (_declarations: unknown[], _source: string, laterHooks: LaterHooks<Hook[]>) => {
        later = laterHooks;
        laterHooks.onRemoved(0, () => cancelled.push("A"));
        laterHooks.onRemoved(1, () => cancelled.push("B"));
        return [Promise.resolve({ waiting: new Promise<Hook[]>(() => {}) }), [fakeHook()]];
      });
      const normalizeCollection = fakeNormalizeCollection([hookA1, hookB]);
      const { agent } = createAgent(normalizeCollection, rawManager as unknown as HookManager<any, any, any>);
      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");
      expect(agent.hookProgress()).toEqual({ hooked: 1, resolving: 0, waiting: 1, notFound: 0, skipped: 0 });

      normalizeCollection.mockReturnValueOnce([hookB]);
      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");
      expect(cancelled).toEqual(["A"]);
      expect(agent.hookProgress()).toEqual({ hooked: 1, resolving: 0, waiting: 0, notFound: 0, skipped: 0 });

      later!.onRemoved(0, () => cancelled.push("A again"));
      expect(cancelled).toEqual(["A", "A again"]);

      normalizeCollection.mockReturnValueOnce([]);
      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");
      expect(cancelled).toEqual(["A", "A again", "B"]);
    });

    it("handles targetReady without waiting for the lookups of configs loaded after it", async () => {
      const rawManager = fakeResolvingHookManager();
      rawManager.resolveHooks.mockImplementationOnce(async () => [new Promise<Hook[]>(() => {})]);
      const { agent } = createAgent(fakeNormalizeCollection([hookA1]), rawManager as unknown as HookManager<any, any, any>);
      await agent.whenTargetReadyHandled();

      void agent.updateFrookyConfig(makeConfig(), "hooks.yaml");
      await waitUntil(() => agent.hookProgress().resolving === 1);
      await agent.whenTargetReadyHandled();

      expect(agent.hookProgress().resolving).toBe(1);
    });

    it("handles targetReady when preparing the stack traces at targetReady throws", async () => {
      const throwingStackTrace: PlatformStackTrace = {
        ...fakeStackTrace,
        prepare: () => {
          throw new Error("no Java frames");
        },
      };
      const manager = fakeResolvingHookManager() as unknown as HookManager<any, any, any>;
      const agent = new FrookyAgent({
        platform: "android",
        hookKinds: [fakeJavaHookKind(fakeNormalizeCollection(), manager), nativeHookKind(throwingStackTrace, "android")],
        stackTrace: throwingStackTrace,
        logLevel: "none",
      });
      createdAgents.push(agent);

      await agent.whenTargetReadyHandled();

      expect(agent.isTargetReady).toBe(true);
      expect(warnSpy).toHaveBeenCalledWith(
        "Failed to prepare the stack traces at targetReady, native hooks' stack traces may lack Java frames: Error: no Java frames",
      );
    });

    it("unhooks a waiting hook that loads after its declaration was removed", async () => {
      const { agent, rawManager, normalizeCollection, resolveClassA } = setupWithPendingClass();
      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");
      normalizeCollection.mockReturnValueOnce([]);
      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");

      const hooks = [fakeHook()];
      resolveClassA(hooks);
      await waitUntil(() => rawManager.unregisterHooks.mock.calls.length > 0);

      expect(rawManager.unregisterHooks).toHaveBeenCalledWith(hooks);
      expect(agent.hookProgress()).toEqual({ hooked: 0, resolving: 0, waiting: 0, notFound: 0, skipped: 0 });
    });

    it("counts installed hooks and the classes still being looked up", async () => {
      const { readiness, markReady } = controlledReadiness();
      const { agent, resolveClassA } = setupWithPendingClass(undefined, readiness);

      const loading = agent.updateFrookyConfig(makeConfig(), "hooks.yaml");
      await waitUntil(() => agent.hookProgress().hooked === 1);

      expect(agent.hookProgress()).toEqual({ hooked: 1, resolving: 1, waiting: 0, notFound: 0, skipped: 0 });

      resolveClassA(null);
      markReady();
      await loading;

      expect(agent.hookProgress()).toEqual({ hooked: 1, resolving: 0, waiting: 0, notFound: 2, skipped: 0 });
    });

    it("marks a hook whose resolving rejected as not found instead of leaving it resolving", async () => {
      const rawManager = fakeResolvingHookManager();
      rawManager.resolveHooks.mockImplementationOnce(async () => [Promise.reject(new Error("no such overload")), Promise.resolve([fakeHook()])]);
      const { agent } = createAgent(fakeNormalizeCollection([hookA1, hookB]), rawManager as unknown as HookManager<any, any, any>);

      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");

      expect(agent.hookProgress()).toEqual({ hooked: 1, resolving: 0, waiting: 0, notFound: 1, skipped: 0 });
      expect(warnSpy).toHaveBeenCalledWith("Failed to hook com.example.A.one (hooks.yaml): no such overload");
      expect(infoSpy).toHaveBeenCalledWith("Loaded hooks.yaml: 2 new; hooked 1 method, 1 not found");
    });

    it("counts no hook as resolving once its manager fails, also if the manager has installed some of its hooks", async () => {
      const rawManager = fakeResolvingHookManager();
      rawManager.resolveHooks.mockImplementationOnce(async (_declarations: unknown[], _source: string, laterHooks: LaterHooks<Hook[]>) => {
        laterHooks.installed(0, [fakeHook()], 1);
        throw new Error("boom");
      });
      const { agent } = createAgent(fakeNormalizeCollection([hookA1, hookB]), rawManager as unknown as HookManager<any, any, any>);

      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");

      expect(agent.hookProgress()).toEqual({ hooked: 1, resolving: 0, waiting: 0, notFound: 1, skipped: 0 });
    });

    it("marks only the hook as not found whose installation throws", async () => {
      const rawManager = fakeResolvingHookManager();
      rawManager.resolveHooks.mockImplementationOnce(async () => [[fakeHook()], [fakeHook()]]);
      rawManager.registerHooks.mockImplementationOnce(() => {
        throw new Error("no memory");
      });
      const { agent } = createAgent(fakeNormalizeCollection([hookA1, hookB]), rawManager as unknown as HookManager<any, any, any>);

      await agent.loadFrookyConfigs([makeConfig()], ["hooks.yaml"]);

      expect(agent.hookProgress()).toEqual({ hooked: 1, resolving: 0, waiting: 0, notFound: 1, skipped: 0 });
      expect(warnSpy).toHaveBeenCalledWith("Failed to hook com.example.A.one (hooks.yaml): no memory");
    });

    it("resolves loadFrookyConfigs() once the hooks that need no event are installed, without waiting for targetReady", async () => {
      const { readiness, markReady } = controlledReadiness();
      const { agent, rawManager, resolveClassA } = setupWithPendingClass(undefined, readiness);

      await agent.loadFrookyConfigs([makeConfig()], ["hooks.yaml"]);

      expect(rawManager.registerHooks).toHaveBeenCalledTimes(1);
      expect(agent.hookProgress()).toEqual({ hooked: 1, resolving: 1, waiting: 0, notFound: 0, skipped: 0 });
      expect(summaryLogs()).toEqual([]);

      resolveClassA([fakeHook()]);
      markReady();
      await waitUntil(() => summaryLogs().length > 0);

      expect(agent.hookProgress()).toEqual({ hooked: 3, resolving: 0, waiting: 0, notFound: 0, skipped: 0 });
      expect(summaryLogs()).toEqual(["Loaded hooks.yaml: 3 new; hooked 3 methods"]);
    });

    it("resolves loadFrookyConfigs() for a config without hooks", async () => {
      const { agent } = createAgent(
        fakeNormalizeCollection(),
        fakePlatformHookManager() as unknown as HookManager<any, any, any>,
        undefined,
        notReady,
      );

      await agent.loadFrookyConfigs([makeConfig({ hookCollections: [] })]);
    });

    it("reports the progress, throttled, ending with nothing resolving", async () => {
      const reports: HookProgress[] = [];
      const { readiness, markReady } = controlledReadiness();
      const { agent, resolveClassA } = setupWithPendingClass((progress) => reports.push(progress), readiness);

      const loading = agent.updateFrookyConfig(makeConfig(), "hooks.yaml");
      await waitUntil(() => reports.length === 1);
      resolveClassA([fakeHook()]);
      markReady();
      await loading;
      await waitUntil(() => reports.length === 2);

      expect(reports).toEqual([
        { hooked: 1, resolving: 1, waiting: 0, notFound: 0, skipped: 0 },
        { hooked: 3, resolving: 0, waiting: 0, notFound: 0, skipped: 0 },
      ]);
    });
  });

  describe("hookStatistics() across hook kinds", () => {
    // a native hook on libc's atoi() and a hook of another kind that its manager installed on the same address
    it("lists the hooks of another kind on the same function and warns about them", async () => {
      const atoi = Process.getModuleByName(LIBC).getExportByName("atoi");
      const rawManager = fakeResolvingHookManager();
      const javaHooks: Hook[] = [];
      rawManager.registerHooks.mockImplementation((hooks: Hook[]) => {
        javaHooks.push(...hooks);
        for (const hook of hooks) hookedAddresses.add("java", hook, atoi, "com.example.A.atoi");
        return hooks.length;
      });
      rawManager.unregisterHooks.mockImplementation((hooks: Hook[]) => hooks.forEach((hook) => hookedAddresses.delete(hook)));
      rawManager.describeInstalledHook.mockReturnValue("com.example.A.atoi");
      const { agent } = createAgent(fakeNormalizeCollection(["com.example.A.atoi"]), rawManager as unknown as HookManager<any, any, any>);
      const config = makeConfig({
        hookCollections: [
          { javaClass: "com.example.A", hooks: [] },
          { module: LIBC, hooks: ["atoi"] },
        ],
      });
      try {
        await agent.updateFrookyConfig(config, "hooks.yaml");

        const alsoHookedBy = agent.hookStatistics().map(({ target, alsoHookedBy }) => [target, alsoHookedBy.map(({ target }) => target)]);
        expect(alsoHookedBy).toEqual([
          ["com.example.A.atoi", [`${LIBC}!atoi`]],
          [`${LIBC}!atoi`, ["com.example.A.atoi"]],
        ]);
        expect(warnSpy.mock.calls.map((call) => String(call[0])).filter((msg) => msg.includes("is the same function as"))).toHaveLength(1);
      } finally {
        await agent.updateFrookyConfig(makeConfig({ hookCollections: [] }), "hooks.yaml");
      }
      expect(javaHooks).toHaveLength(1);
      expect(hookedAddresses.hooksOfOtherKindsAt(javaHooks[0])).toEqual([]);
    });
  });

  // Real native hooks on atoi() of the C library, which the tests call with texts that no other thread of the app passes.
  describe("records", () => {
    const atoi = new NativeFunction(Process.getModuleByName(LIBC).getExportByName("atoi"), "int", ["pointer"]);
    const callAtoi = (text: string) => atoi(Memory.allocUtf8String(text));
    const atoiHook = (...param: unknown[]) => ({ symbol: "atoi", params: [param.length > 0 ? param : ["const char *", "text"]], returns: "int" });

    function hookFile(metadata: FrookyMetadata, ...hooks: unknown[]): InputFrookyConfig {
      return makeConfig({ metadata, hookCollections: [{ module: LIBC, hooks }] as InputFrookyConfig["hookCollections"] });
    }

    // A jailed iPhone records the calls of the app's own binaries, not the ones a test makes.
    const itRecordingOwnCalls = canCompileCModule ? it : it.skip;

    const loaded: { agent: FrookyAgent; ids: string[] }[] = [];

    // A detach in the tests unloads no script, so the hooks on atoi() are removed here.
    afterEach(async () => {
      for (const { agent, ids } of loaded.splice(0)) {
        for (const id of ids) await agent.updateFrookyConfig(makeConfig({ hookCollections: [] }), id);
      }
    });

    function setup() {
      const sent: BaseEvent[] = [];
      const manager = fakePlatformHookManager() as unknown as HookManager<any, any, any>;
      const { agent: frookyAgent } = createAgent(fakeNormalizeCollection(), manager, undefined, ImmediateReadiness, (events) => sent.push(...events));
      const ids: string[] = [];
      loaded.push({ agent: frookyAgent, ids });
      const agent = {
        updateFrookyConfig(config: InputFrookyConfig, id: string) {
          ids.push(id);
          return frookyAgent.updateFrookyConfig(config, id);
        },
        loadFrookyConfigs(configs: InputFrookyConfig[], configIds: string[]) {
          ids.push(...configIds);
          return frookyAgent.loadFrookyConfigs(configs, configIds);
        },
        hookSummary: () => frookyAgent.hookSummary(),
        hookProgress: () => frookyAgent.hookProgress(),
        hookStatistics: () => frookyAgent.hookStatistics(),
      };
      const records = (type: string): OutputRecord[] =>
        sent.map((event) => JSON.parse(JSON.stringify(event)) as OutputRecord).filter((record) => record.type === type);
      const callsWith = (text: string) => records("call").filter((call) => call.argsIn?.[0]?.value === text);
      // The `id`, the time and the address differ between runs.
      const hookRecords = () => records("hook").map(({ id: _id, timestamp: _timestamp, address: _address, ...fields }) => fields);
      const untilHooksRecord = () =>
        untilHooked(
          () => callAtoi("1"),
          () => callsWith("1").length > 0,
        );
      return { agent, callsWith, hookRecords, untilHooksRecord };
    }

    describe("the records of calls", () => {
      itRecordingOwnCalls(
        "has one record for a call that the hooks of several hook files record in the same way, with each of these hook files",
        async () => {
          const { agent, callsWith, untilHooksRecord } = setup();
          await agent.loadFrookyConfigs(
            [
              hookFile({ id: "rule-a" }, atoiHook()),
              hookFile({ name: "A file without an id" }, atoiHook()),
              hookFile({ id: "rule-c" }, atoiHook("const char *", "number")),
              hookFile({ id: "rule-d" }, atoiHook("const char *", "text", { argFilter: { startsWith: "never" } })),
            ],
            ["rules/a.yaml", "rules/b.yaml", "rules/c.yaml", "rules/d.yaml"],
          );
          await untilHooksRecord();

          expect(callAtoi("4242")).toBe(4242);
          await waitUntil(() => callsWith("4242").length >= 2);

          const calls = callsWith("4242").map((call): OutputRecord => ({
            ...call,
            hookFiles: (call.hookFiles as string[]).toSorted((a, b) => a.localeCompare(b)),
          }));
          const [merged] = calls.filter((call) => call.argsIn[0].name === "text");
          expect(calls.map((call) => [call.argsIn[0].name, call.hookFiles]).sort(([a], [b]) => String(a).localeCompare(String(b)))).toEqual([
            ["number", ["rule-c"]],
            ["text", ["rule-a", "rules/b.yaml"]],
          ]);
          expect([merged.type, merged.kind, merged.module, merged.symbol, merged.returnValue.value]).toEqual(["call", "native", LIBC, "atoi", 4242]);

          const summary = new Map(agent.hookSummary().map((row) => [row.hookFile, row]));
          for (const file of ["rule-a", "rules/b.yaml", "rule-c"]) expect(summary.get(file)!.recorded).toBeGreaterThan(0);
          expect(summary.get("rule-d")!.recorded).toBe(0);
          expect(summary.get("rule-d")!.filtered).toBeGreaterThan(0);
        },
      );

      itRecordingOwnCalls("names the hook file of a single hook too", async () => {
        const { agent, callsWith, untilHooksRecord } = setup();
        await agent.updateFrookyConfig(hookFile({ id: "rule-a" }, atoiHook()), "rules/a.yaml");
        await untilHooksRecord();

        callAtoi("4243");
        await waitUntil(() => callsWith("4243").length > 0);

        expect(callsWith("4243").map((call) => call.hookFiles)).toEqual([["rule-a"]]);
      });
    });

    describe("the records of hooks", () => {
      // The test agent is an Android one on every platform, and skips this function by the name of its module.
      const blocked = { module: "libc.so", hooks: ["pthread_getspecific"] };
      const withBlocked = (config: InputFrookyConfig): InputFrookyConfig => ({
        ...config,
        hookCollections: [...config.hookCollections, blocked] as InputFrookyConfig["hookCollections"],
      });
      const skipped = {
        module: "libc.so",
        symbol: "pthread_getspecific",
        reason: "Frida's Interceptor uses it itself, so installing the hook hangs the app",
      };
      const missing = { symbol: "frooky_no_such_function" };
      const named = (symbol: string, state: string, file = "rule-a") => ({
        type: "hook",
        state,
        hookFile: file,
        kind: "native",
        module: LIBC,
        symbol,
      });
      const bySymbol = (records: OutputRecord[]) => [...records].sort((a, b) => `${a.symbol} ${a.state}`.localeCompare(`${b.symbol} ${b.state}`));

      it("has a hook that is found but can't be installed as skipped, with the reason", async () => {
        const { agent, hookRecords } = setup();
        const reason = "'slice.length: nope' of param 'str' names no parameter of the hook";

        await agent.updateFrookyConfig(
          hookFile({ id: "rule-a" }, { symbol: "atoi", params: [["const char *", "str", { slice: { length: "nope" } }]] }),
          "rules/a.yaml",
        );
        await waitUntil(() => hookRecords().length >= 1);

        expect(hookRecords()).toEqual([{ ...named("atoi", "skipped"), reason }]);
        expect(agent.hookProgress()).toEqual({ hooked: 0, resolving: 0, waiting: 0, notFound: 0, skipped: 1 });
        expect(agent.hookStatistics().map(({ target, state }) => [target, state])).toEqual([[`${LIBC}!atoi`, "skipped"]]);
        expect(agent.hookSummary().map((row) => [row.state, row.reason])).toEqual([["skipped", reason]]);

        await agent.updateFrookyConfig(hookFile({ id: "rule-a" }, missing), "rules/a.yaml");
        await waitUntil(() => hookRecords().length >= 3);
        expect(bySymbol(hookRecords()).filter(({ symbol }) => symbol === "atoi")).toEqual([
          named("atoi", "removed"),
          { ...named("atoi", "skipped"), reason },
        ]);
      });

      it("has one record for each hook that is hooked, not found or skipped, and one when it is removed", async () => {
        const { agent, hookRecords } = setup();

        await agent.updateFrookyConfig(withBlocked(hookFile({ id: "rule-a" }, atoiHook(), missing)), "rules/a.yaml");
        await waitUntil(() => hookRecords().length >= 3);

        expect(bySymbol(hookRecords())).toEqual([
          named("atoi", "hooked"),
          named("frooky_no_such_function", "notFound"),
          { ...named("pthread_getspecific", "skipped"), ...skipped },
        ]);

        await agent.updateFrookyConfig(withBlocked(hookFile({ id: "rule-a" }, missing)), "rules/a.yaml");
        await waitUntil(() => hookRecords().length >= 4);

        expect(hookRecords().slice(3)).toEqual([named("atoi", "removed")]);
      });

      it("has a record for a skipped hook that is removed, or that moves to a new id of its hook file", async () => {
        const { agent, hookRecords } = setup();

        await agent.updateFrookyConfig(withBlocked(hookFile({ id: "rule-a" })), "rules/a.yaml");
        await agent.updateFrookyConfig(withBlocked(hookFile({ id: "rule-renamed" })), "rules/a.yaml");
        await agent.updateFrookyConfig(hookFile({ id: "rule-renamed" }, missing), "rules/a.yaml");
        await waitUntil(() => hookRecords().some(({ state }) => state === "notFound"));

        expect(hookRecords().map(({ state, hookFile: file, symbol, reason }) => [state, file, symbol, reason])).toEqual([
          ["skipped", "rule-a", skipped.symbol, skipped.reason],
          ["removed", "rule-a", skipped.symbol, undefined],
          ["skipped", "rule-renamed", skipped.symbol, skipped.reason],
          ["removed", "rule-renamed", skipped.symbol, undefined],
          ["notFound", "rule-renamed", missing.symbol, undefined],
        ]);
        expect(agent.hookSummary().map(({ state }) => state)).toEqual(["notFound"]);
      });

      it("keeps two hook files with the same name apart", async () => {
        const { agent, hookRecords } = setup();

        await agent.loadFrookyConfigs(
          [withBlocked(hookFile({}, atoiHook())), withBlocked(hookFile({}, missing))],
          ["rules/hooks.yaml", "hooks.yaml"],
        );
        await waitUntil(() => hookRecords().length >= 4);

        expect(bySymbol(hookRecords()).map(({ state, hookFile: file }) => [state, file])).toEqual([
          ["hooked", "rules/hooks.yaml"],
          ["notFound", "hooks.yaml"],
          ["skipped", "rules/hooks.yaml"],
          ["skipped", "hooks.yaml"],
        ]);
        expect(agent.hookProgress().skipped).toBe(2);
      });

      it("has a record for a hook that waits for its module, with what it waits for", async () => {
        const { agent, hookRecords } = setup();
        const config = makeConfig({
          hookCollections: [{ module: "libfrooky_never_loaded.so", hooks: [{ symbol: "run" }] }] as InputFrookyConfig["hookCollections"],
        });

        await agent.updateFrookyConfig(config, "rules/later.yaml");
        await waitUntil(() => hookRecords().length >= 1);

        const [{ waitsFor, ...record }] = hookRecords();
        expect(record).toEqual({
          type: "hook",
          state: "waiting",
          hookFile: "rules/later.yaml",
          kind: "native",
          module: "libfrooky_never_loaded.so",
          symbol: "run",
        });
        expect(String(waitsFor)).toContain("libfrooky_never_loaded.so");
      });

      itRecordingOwnCalls("moves the hooks to the new id when the id of their hook file changes", async () => {
        const { agent, hookRecords, callsWith, untilHooksRecord } = setup();
        await agent.updateFrookyConfig(hookFile({ id: "rule-a" }, atoiHook(), missing), "rules/a.yaml");
        await waitUntil(() => hookRecords().length >= 2);
        await untilHooksRecord();

        await agent.updateFrookyConfig(hookFile({ id: "rule-renamed" }, atoiHook(), missing), "rules/a.yaml");
        await waitUntil(() => hookRecords().length >= 6);

        expect(bySymbol(hookRecords().slice(2))).toEqual([
          named("atoi", "hooked", "rule-renamed"),
          named("atoi", "removed"),
          named("frooky_no_such_function", "notFound", "rule-renamed"),
          named("frooky_no_such_function", "removed"),
        ]);

        callAtoi("4244");
        await waitUntil(() => callsWith("4244").length > 0);
        expect(callsWith("4244").map((call) => call.hookFiles)).toEqual([["rule-renamed"]]);
      });

      it("says why a hook wasn't found, also in the summary, until a retry finds no reason", async () => {
        const sent: BaseEvent[] = [];
        const manager = fakeResolvingHookManager();
        manager.resolveHooks.mockImplementationOnce(async () => [Promise.reject(new Error("no such overload"))]);
        manager.resolveHooks.mockImplementationOnce(async () => [null]);
        const { agent } = createAgent(
          fakeNormalizeCollection([{ javaClass: "com.example.A", method: "one" }]),
          manager as unknown as HookManager<any, any, any>,
          undefined,
          ImmediateReadiness,
          (events) => sent.push(...events),
        );
        const states = () =>
          sent.map((event) => JSON.parse(JSON.stringify(event)) as OutputRecord).map(({ state, hookFile: file, reason }) => [state, file, reason]);
        const summary = () => agent.hookSummary().map(({ state, hookFile: file, reason }) => [state, file, reason]);
        const load = (id: string, retryNotFound?: boolean) =>
          agent.updateFrookyConfig(makeConfig({ metadata: { id } }), "rules/a.yaml", retryNotFound);

        await load("rule-a");
        expect(summary()).toEqual([["notFound", "rule-a", "no such overload"]]);
        await load("rule-renamed");
        expect(summary()).toEqual([["notFound", "rule-renamed", "no such overload"]]);
        await load("rule-renamed", true);
        expect(summary()).toEqual([["notFound", "rule-renamed", undefined]]);

        await waitUntil(() => states().length >= 4);
        expect(states()).toEqual([
          ["notFound", "rule-a", "no such overload"],
          ["removed", "rule-a", undefined],
          ["notFound", "rule-renamed", "no such overload"],
          ["notFound", "rule-renamed", undefined],
        ]);
      });

      itRecordingOwnCalls("summarizes every hook with its state and its calls", async () => {
        const { agent, callsWith, untilHooksRecord } = setup();
        await agent.updateFrookyConfig(withBlocked(hookFile({ id: "rule-a" }, atoiHook(), missing)), "rules/a.yaml");
        await untilHooksRecord();
        const recorded = callsWith("1").length;

        const rows = agent.hookSummary().map(({ target, ...row }) => {
          const { address: _address, ...nativeTarget } = target as NativeHookTarget;
          return { ...row, target: nativeTarget };
        });

        expect(bySymbol(rows.map((row) => ({ ...row, symbol: row.target.symbol })))).toEqual([
          {
            hookFile: "rule-a",
            kind: "native",
            target: { module: LIBC, symbol: "atoi" },
            state: "hooked",
            recorded: rows[0].recorded,
            filtered: 0,
            symbol: "atoi",
          },
          {
            hookFile: "rule-a",
            kind: "native",
            target: { module: LIBC, symbol: "frooky_no_such_function" },
            state: "notFound",
            recorded: 0,
            filtered: 0,
            symbol: "frooky_no_such_function",
          },
          {
            hookFile: "rule-a",
            kind: "native",
            target: { module: skipped.module, symbol: skipped.symbol },
            state: "skipped",
            recorded: 0,
            filtered: 0,
            reason: skipped.reason,
            symbol: skipped.symbol,
          },
        ]);
        expect(rows.find((row) => row.state === "hooked")!.recorded).toBeGreaterThanOrEqual(recorded);
      });
    });
  });

  // An ignored signal doesn't end the process of the tests. On an iPhone without a jailbreak, frooky can't see the call.
  (canCompileCModule ? it : it.skip)("sends the events before it reports that the app ends itself", async () => {
    const SIGTERM = 15;
    const [signal, kill] = ["signal", "kill"].map((name) => Module.getGlobalExportByName(name));
    const handle = new NativeFunction(signal, "pointer", ["int", "pointer"]);
    const order: string[] = [];
    const { agent } = createAgent(
      fakeNormalizeCollection(),
      fakePlatformHookManager() as unknown as HookManager<any, any, any>,
      undefined,
      ImmediateReadiness,
      (events) => order.push(...events.map((event) => (event as TestEvent).label)),
    );
    const SIG_IGN = ptr(1);
    const previous = handle(SIGTERM, SIG_IGN);
    try {
      agent.reportSelfTermination(({ call }, received) => {
        order.push(call);
        received();
      });
      Interceptor.flush();
      agent.addEventToLog(new TestEvent("last"));
      new NativeFunction(kill, "int", ["int", "int"])(Process.id, SIGTERM);

      expect(order).toEqual(["last", `kill(${Process.id}, SIGTERM)`]);
    } finally {
      handle(SIGTERM, previous);
      await agent.prepareDetach();
    }
  });

  describe("prepareDetach()", () => {
    it("unhooks managers, flushes remaining buffered events, and stops the event sender", async () => {
      const sentBatches: BaseEvent[][] = [];
      const rawManager = fakePlatformHookManager();
      const { agent } = createAgent(
        fakeNormalizeCollection(),
        rawManager as unknown as HookManager<any, any, any>,
        undefined,
        ImmediateReadiness,
        (events) => sentBatches.push(events),
      );

      const event1 = new TestEvent("buffered-1");
      const event2 = new TestEvent("buffered-2");
      agent.addEventToLog(event1);
      agent.addEventToLog(event2);
      expect(sentBatches).toEqual([]);

      await agent.prepareDetach();

      expect(rawManager.prepareDetach).toHaveBeenCalledTimes(1);
      expect(sentBatches).toEqual([[event1, event2]]);

      // sender interval is stopped so later events are not sent automatically
      agent.addEventToLog(new TestEvent("after-detach"));
      await new Promise((r) => setTimeout(r, 150));
      expect(sentBatches).toEqual([[event1, event2]]);
    });

    it("records the calls that an exception left, also before the summary", async () => {
      const sent: BaseEvent[] = [];
      const manager = fakePlatformHookManager() as unknown as HookManager<any, any, any>;
      const { agent } = createAgent(fakeNormalizeCollection(), manager, undefined, ImmediateReadiness, (events) => sent.push(...events));
      const ended: string[] = [];
      const leaveByException = (label: string) => {
        const call = { sp: stackBounds()!.low.add(0x8000) };
        unwoundCalls.enter(call, { ended: () => (ended.push(label), agent.addEventToLog(new TestEvent(label))) });
        unwoundCalls.onUnwind(call.sp, () => ({ type: "Why" }));
      };

      leaveByException("before the summary");
      agent.hookSummary();
      expect(ended).toEqual(["before the summary"]);

      leaveByException("after it");
      await agent.prepareDetach();
      expect(sent.map((event) => (event as TestEvent).label)).toEqual(["before the summary", "after it"]);
    });

    it("flushes pending app-thread console logs before resolving", async () => {
      const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});
      const rawManager = fakePlatformHookManager();
      createAgent(fakeNormalizeCollection(), rawManager as unknown as HookManager<any, any, any>, undefined, ImmediateReadiness, () => {}, "info");
      const agent = createdAgents[createdAgents.length - 1];
      consoleLogSpy.mockClear();

      runOnNewThread(() => {
        logger.info("app-thread-log");
      });
      expect(consoleLogSpy).not.toHaveBeenCalled();

      await agent.prepareDetach();

      expect(consoleLogSpy).toHaveBeenCalledWith("app-thread-log");
      consoleLogSpy.mockRestore();
    });

    it("keeps multiple FrookyAgent instances isolated with independent event senders", async () => {
      const sentA: BaseEvent[] = [];
      const sentB: BaseEvent[] = [];
      const { agent: agentA } = createAgent(
        fakeNormalizeCollection(),
        fakePlatformHookManager() as unknown as HookManager<any, any, any>,
        undefined,
        ImmediateReadiness,
        (events) => sentA.push(...events),
      );
      const { agent: agentB } = createAgent(
        fakeNormalizeCollection(),
        fakePlatformHookManager() as unknown as HookManager<any, any, any>,
        undefined,
        ImmediateReadiness,
        (events) => sentB.push(...events),
      );

      const eventA = new TestEvent("from-a");
      const eventB = new TestEvent("from-b");
      agentA.addEventToLog(eventA);
      agentB.addEventToLog(eventB);

      await agentA.prepareDetach();
      expect(sentA).toEqual([eventA]);
      // detaching agentA does not flush or stop agentB
      expect(sentB).toEqual([]);

      await agentB.prepareDetach();
      expect(sentB).toEqual([eventB]);
    });

    it("flushes a scheduled progress report before detaching", async () => {
      const reports: HookProgress[] = [];
      const rawManager = fakeResolvingHookManager();
      rawManager.resolveHooks.mockImplementationOnce(async () => [[fakeHook()]]);
      const { agent } = createAgent(
        fakeNormalizeCollection([{ javaClass: "com.example.A", method: "one" }]),
        rawManager as unknown as HookManager<any, any, any>,
        (progress) => reports.push(progress),
      );

      await agent.updateFrookyConfig(makeConfig(), "hooks.yaml");
      expect(reports).toEqual([]);

      await agent.prepareDetach();

      expect(reports).toEqual([{ hooked: 1, resolving: 0, waiting: 0, notFound: 0, skipped: 0 }]);
    });

    it("checkFrookyConfigs() resolves declarations without registering hooks", async () => {
      const rawManager = fakeResolvingHookManager();
      const pending = new Promise<Hook[] | null>(() => {});
      rawManager.resolveHooks.mockImplementationOnce(async () => [[fakeHook()], { waiting: pending }, null]);
      const declarations = [
        { javaClass: "com.example.A", method: "found" },
        { javaClass: "com.example.B", method: "late" },
        { javaClass: "com.example.A", method: "missing" },
      ];
      const { agent } = createAgent(fakeNormalizeCollection(declarations), rawManager as unknown as HookManager<any, any, any>);

      const checked = await agent.checkFrookyConfigs([makeConfig()], ["a/b.yaml"]);

      expect(rawManager.registerHooks).not.toHaveBeenCalled();
      expect(checked).toEqual([
        { config: "a/b.yaml", target: "com.example.A.found", state: "resolved" },
        { config: "a/b.yaml", target: "com.example.B.late", state: "waiting" },
        { config: "a/b.yaml", target: "com.example.A.missing", state: "notFound" },
      ]);
    });
  });
});
