import type { PlatformSpec } from "./entryPoint";
import { createRpcExports, createStandalone } from "./entryPoint";
import type { HookKindDefinition } from "./hook/hookKind";
import { ImmediateReadiness } from "./platform";
import type { PlatformStackTrace } from "./platformStackTrace";

const fakeStackTrace: PlatformStackTrace = { build: () => ({ java: [], native: [] }) };

function makeSpec(overrides: Partial<PlatformSpec> = {}): PlatformSpec {
  return {
    platform: "ios",
    assertAvailable: () => {},
    describeApp: () => ({ identifier: "org.example.app" }),
    hookKinds: () => [],
    stackTrace: fakeStackTrace,
    readiness: () => ImmediateReadiness,
    userScriptGlobals: () => [],
    ...overrides,
  };
}

describe("createRpcExports()", () => {
  it("checks assertAvailable() on loadUserScript and initFrookyAgent", async () => {
    const exports = createRpcExports(
      makeSpec({
        assertAvailable: () => {
          throw new Error("wrong platform");
        },
      }),
    );

    await expect(exports.loadUserScript("test.js", "")).rejects.toThrow("wrong platform");
    expect(() => exports.initFrookyAgent("none")).toThrow("wrong platform");
  });

  it("reads the version of ART before it creates the hook managers, which can crash on an unknown one", async () => {
    const steps: string[] = [];
    const exports = createRpcExports(
      makeSpec({
        artVersion: () => {
          steps.push("version of ART");
          return "361153460";
        },
        hookKinds: () => {
          steps.push("hook managers");
          return [];
        },
      }),
    );
    try {
      exports.initFrookyAgent("none");
      expect(steps).toEqual(["version of ART", "hook managers"]);
    } finally {
      await exports.prepareDetach();
    }
  });

  it("deoptimizes Java only on a platform that has it", () => {
    let calls = 0;
    createRpcExports(makeSpec({ deoptimizeJava: () => void calls++ })).deoptimizeJava();
    createRpcExports(makeSpec()).deoptimizeJava();
    expect(calls).toBe(1);
  });

  it("rejects calls before initFrookyAgent() and rejects double initialization", async () => {
    const exports = createRpcExports(makeSpec());
    try {
      expect(() => exports.loadFrookyConfigs([])).toThrow("frookyAgent is not initialized");
      expect(() => exports.hookStatistics()).toThrow("frookyAgent is not initialized");
      expect(exports.prepareDetach()).toBeUndefined();

      exports.initFrookyAgent("none");
      expect(() => exports.initFrookyAgent("none")).toThrow("frookyAgent is already initialized");
      await exports.loadFrookyConfigs([]);
      expect(exports.hookStatistics()).toEqual([]);
    } finally {
      await exports.prepareDetach();
    }
  });

  it("restores the hooked methods if Frida unloads the agent, but not if the app ends", async () => {
    const prepareDetach = fn(async (): Promise<void> => {});
    const manager = { prepareDetach, crashHookLookup: () => undefined };
    const hookKind = { kind: "objc", createManager: () => manager } as unknown as HookKindDefinition;
    const exports = createRpcExports(makeSpec({ hookKinds: () => [hookKind] }));
    await exports.dispose("unload");

    exports.initFrookyAgent("none");
    try {
      await exports.dispose("exit");
      expect(prepareDetach).not.toHaveBeenCalled();
      await exports.dispose("unload");
      expect(prepareDetach).toHaveBeenCalledTimes(1);
    } finally {
      await exports.prepareDetach();
    }
  });

  it("awaits async userScriptGlobals() and exposes globals and require() to user scripts", async () => {
    const recorded: unknown[] = [];
    const fakeBridge = { record: (value: unknown) => recorded.push(value) };
    const sources: string[] = [];
    const exports = createRpcExports(
      makeSpec({
        userScriptGlobals: async (source) => {
          sources.push(source);
          await Promise.resolve();
          return [{ module: "fake-bridge", global: "FakeBridge", value: fakeBridge }];
        },
      }),
    );

    await exports.loadUserScript("user.js", 'FakeBridge.record("global"); require("fake-bridge").record("require");');

    expect(sources).toHaveLength(1);
    expect(recorded).toEqual(["global", "require"]);
  });
});

describe("createStandalone()", () => {
  it("checks assertAvailable(), constructs the agent and loads embedded configs", async () => {
    expect(() =>
      createStandalone(
        makeSpec({
          assertAvailable: () => {
            throw new Error("unavailable");
          },
        }),
        [],
      ),
    ).toThrow("unavailable");

    const agent = createStandalone(makeSpec(), [{ hookCollections: [] }]);
    try {
      expect(agent.isTargetReady).toBe(true);
      expect(agent.hookStatistics()).toEqual([]);
    } finally {
      await agent.prepareDetach();
    }
  });
});
