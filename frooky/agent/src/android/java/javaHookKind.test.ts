import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import type { InputFrookyConfig } from "../../shared/input/frookyConfig";
import type { FrookySettings } from "../../shared/frookySettings";
import { normalizeKindHooks } from "../../shared/hook/hookKind";
import type { InputJavaHookCollection } from "../../shared/input/inputJavaHookCollection";
import { mergeSettings } from "../../shared/input/inputSettings";
import { logger } from "../../shared/logger";
import { javaHookKind } from "./javaHookKind";

const defaultSettings: FrookySettings = {
  hookSettings: { ...DEFAULT_HOOK_SETTINGS },
  decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS },
};

describe("javaHookKind()", () => {
  let warnSpy: Mock;

  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it("describes targets and lookups with and without a custom classLoader", () => {
    const kind = javaHookKind();
    const plain = {
      javaClass: "com.example.Foo",
      method: "bar",
      hookSettings: DEFAULT_HOOK_SETTINGS,
      decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
    };
    const custom = { ...plain, classLoader: "com.example.PluginLoader" };

    expect(kind.describeTarget(plain)).toBe("com.example.Foo.bar");
    expect(kind.lookupKey(plain)).toBe("com.example.Foo");
    expect(kind.describeLookup(plain)).toBe("Java class 'com.example.Foo'");
    expect(kind.lookupKey(custom)).toBe("com.example.Foo@com.example.PluginLoader");
    expect(kind.describeLookup(custom)).toBe("Java class 'com.example.Foo' from class loader 'com.example.PluginLoader'");
  });

  it("collects hooks across Java collections, ignores non-Java collections and cascades settings to params and returns", () => {
    const kind = javaHookKind();
    const fileSettings: FrookySettings = {
      hookSettings: { ...DEFAULT_HOOK_SETTINGS, maxStackFrames: 10, callerFilter: { startsWith: "file" } },
      decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS, maxDepth: 3 },
    };
    const javaCollection: InputJavaHookCollection = {
      javaClass: "com.example.Foo",
      settings: { maxStackFrames: 20, maxItems: 7 },
      hooks: [
        "plain",
        {
          method: "overridden",
          settings: { maxStackFrames: 30, byteFormat: "hex" },
          params: [["int", "flags", { decoder: { bitmask: { B: 2 } } }]],
          returns: { maxItems: 9 },
        },
      ],
    };
    const config: InputFrookyConfig = {
      hookCollections: [{ module: "libc.so", hooks: ["atoi"] }, javaCollection, { javaClass: "com.example.Bar", hooks: ["baz"] }],
    };

    const [plain, overridden, baz] = normalizeKindHooks(kind, config, fileSettings, "hooks.yaml");

    expect([plain.method, overridden.method, baz.method]).toEqual(["plain", "overridden", "baz"]);
    expect(plain.hookSettings).toEqual({ ...DEFAULT_HOOK_SETTINGS, maxStackFrames: 20, callerFilter: { matches: "^file" } });
    expect(plain.decoderSettings).toEqual({
      maxDepth: 3,
      maxItems: 7,
      maxLength: 1000,
      maxBytesRead: 1024 * 1024,
      byteFormat: "auto",
      objectId: false,
    });
    expect(overridden.hookSettings).toEqual({ ...DEFAULT_HOOK_SETTINGS, maxStackFrames: 30, callerFilter: { matches: "^file" } });
    expect(overridden.params![0].settings).toEqual({
      ...DEFAULT_DECODER_SETTINGS,
      maxDepth: 3,
      maxItems: 7,
      byteFormat: "hex",
      decoder: { bitmask: { B: 2 } },
    });
    expect(overridden.returns).toEqual({
      maxDepth: 3,
      maxItems: 9,
      maxLength: 1000,
      maxBytesRead: 1024 * 1024,
      byteFormat: "hex",
      objectId: false,
      ownLimits: { maxItems: 9 },
    });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("hands 'types' of the hook file on to the hooks", () => {
    const config: InputFrookyConfig = {
      types: { "com.example.Session": { decoder: "string" } },
      hookCollections: [{ javaClass: "com.example.Foo", hooks: ["bar"] }],
    };

    const [hook] = normalizeKindHooks(javaHookKind(), config, defaultSettings, "hooks.yaml");

    expect(hook.settingsByType).toEqual({ "com.example.Session": { decoder: "string" } });
  });

  it("resets installEarly and nativeStackTrace of the file on Java hooks without a warning", () => {
    const kind = javaHookKind();
    const config: InputFrookyConfig = {
      hookCollections: [
        { javaClass: "java.lang.Object", hooks: ["$init"] },
        { javaClass: "com.example.Foo", hooks: ["bar", "baz"] },
      ],
    };

    const settings = mergeSettings(defaultSettings, { installEarly: true, nativeStackTrace: true, javaStackTrace: true });

    const hooks = normalizeKindHooks(kind, config, settings, "hooks.yaml");

    expect(hooks.map((hook) => [hook.method, hook.hookSettings])).toEqual([
      ["bar", { ...DEFAULT_HOOK_SETTINGS, javaStackTrace: true }],
      ["baz", { ...DEFAULT_HOOK_SETTINGS, javaStackTrace: true }],
    ]);
    expect(warnSpy.mock.calls.map(([message]) => message as string).filter((message) => !message.includes("java.lang.Object"))).toEqual([]);
  });
});
