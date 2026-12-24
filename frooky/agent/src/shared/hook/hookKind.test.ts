import type { Param } from "../decoders/decodable";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../defaultValues";
import type { ArgFilter, FrookySettings, HookSettings } from "../frookySettings";
import { isObjcHookCollection } from "../inputParsing/inputObjcHookCollection";
import { mergeSettings } from "../inputParsing/inputSettings";
import { logger } from "../logger";
import type { SupportedHookSettings } from "./hookKind";
import {
  COLLECTION_KINDS,
  describeLookupName,
  dropInvalidValueFilters,
  dropInvalidCallerFilters,
  normalizeKindHooks,
  resetUnsupportedSettings,
} from "./hookKind";

const defaultSettings: FrookySettings = {
  hookSettings: { ...DEFAULT_HOOK_SETTINGS },
  decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS },
};

describe("COLLECTION_KINDS", () => {
  it("identifies each hook collection kind by its predicate", () => {
    const identify = (collection: object) => COLLECTION_KINDS.find((kind) => kind.isCollection(collection))?.kind;

    expect(identify({ javaClass: "com.example.Foo", hooks: [] })).toBe("java");
    expect(identify({ objcClass: "NSUserDefaults", hooks: [] })).toBe("objc");
    expect(identify({ swiftClass: "MyApp.Service", hooks: [] })).toBe("swift");
    expect(identify({ swiftStruct: "MyApp.Model", hooks: [] })).toBe("swift");
    expect(identify({ swiftEnum: "MyApp.State", hooks: [] })).toBe("swift");
    expect(identify({ module: "libc.so", hooks: [] })).toBe("native");
    expect(identify({})).toBeUndefined();
  });
});

describe("describeLookupName()", () => {
  it("quotes exact names and marks wildcard patterns with 'matching'", () => {
    expect(describeLookupName("NSUserDefaults")).toBe("'NSUserDefaults'");
    expect(describeLookupName("NSURL*")).toBe("matching 'NSURL*'");
  });
});

describe("the hooks of a kind", () => {
  let warnSpy: Mock;

  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  const javaSupported: SupportedHookSettings = {
    maxStackFrames: true,
    nativeStackTrace: false,
    javaStackTrace: true,
    callerFilter: true,
    installEarly: false,
  };

  function hookWith(overrides: Partial<HookSettings> = {}): { method: string; hookSettings: HookSettings } {
    return { method: "run", hookSettings: { ...DEFAULT_HOOK_SETTINGS, ...overrides } };
  }

  it("resets the settings a kind doesn't support on every hook, without a warning, and keeps the others", () => {
    const supported = { javaStackTrace: true, maxStackFrames: 12, callerFilter: { startsWith: "com.app." } };
    const hooks = [hookWith({ installEarly: true, nativeStackTrace: true, ...supported }), hookWith({ installEarly: true }), hookWith(supported)];

    expect(resetUnsupportedSettings(hooks, javaSupported)).toEqual([hookWith(supported), hookWith(), hookWith(supported)]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("drops the hooks with an invalid callerFilter and warns once per filter", () => {
    const valid = hookWith({ callerFilter: { matches: "org.owasp.*" } });
    const invalid = hookWith({ callerFilter: { not: { matches: "org.owasp.**" } } });

    expect(dropInvalidCallerFilters([valid, invalid, invalid, hookWith()], "Java", "hooks.yaml")).toEqual([valid, hookWith()]);
    const messages = warnSpy.mock.calls.map(([message]) => message as string);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('Skipping the Java hooks of hooks.yaml with the invalid callerFilter {"not":{"matches":"org.owasp.**"}}');
  });

  it("drops the hooks with an invalid argFilter", () => {
    const params = (argFilter?: ArgFilter): Param[] => [{ type: "int", direction: "in", settings: { ...DEFAULT_DECODER_SETTINGS, argFilter } }];
    const valid = [{ symbol: "a" }, { symbol: "b", params: params({ min: 1, max: 1 }) }, { method: "c", params: params() }];
    const invalid = [
      { symbol: "d", params: params({ min: 2, max: 1 }) },
      { method: "e", params: [...params(), ...params({ matches: "(?i)text" })] },
    ];

    expect(dropInvalidValueFilters([...valid, ...invalid], "native", "hooks.yaml")).toEqual(valid);
    const messages = warnSpy.mock.calls.map(([message]) => message as string);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toBe('Skipping a native hook of hooks.yaml with the invalid argFilter {"min":2,"max":1}: min 2 is greater than max 1');
    expect(messages[1]).toContain('with the invalid argFilter {"matches":"(?i)text"}: ');
  });

  it("drops the hooks with an invalid returnFilter, with and without a declared return type", () => {
    const settings = (returnFilter: ArgFilter) => ({ ...DEFAULT_DECODER_SETTINGS, returnFilter });
    const valid = [
      { symbol: "a", returns: { type: "int", settings: settings({ equals: -1 }) } },
      { method: "b", returns: settings({ not: { equals: 0 } }) },
    ];
    const invalid = [
      { symbol: "c", returns: { type: "int", settings: settings({ min: 2, max: 1 }) } },
      { method: "d", returns: settings({ min: 2, max: 1 }) },
    ];

    expect(dropInvalidValueFilters([...valid, ...invalid], "native", "hooks.yaml")).toEqual(valid);
    expect(warnSpy.mock.calls.map(([message]) => message)).toEqual(
      Array(2).fill('Skipping a native hook of hooks.yaml with the invalid returnFilter {"min":2,"max":1}: min 2 is greater than max 1'),
    );
  });

  it("filters matching collections, merges settings, resets unsupported ones and runs finalizeHook in normalizeKindHooks()", () => {
    const finalized: HookSettings[] = [];
    const result = normalizeKindHooks(
      {
        name: "Objective-C",
        isCollection: isObjcHookCollection,
        supportedSettings: { maxStackFrames: true, nativeStackTrace: true, javaStackTrace: false, callerFilter: true, installEarly: false },
        normalizeCollection: (collection, { hookSettings }) => collection.hooks.map((hook) => ({ method: String(hook), hookSettings })),
        finalizeHook: (hook) => {
          finalized.push(hook.hookSettings);
          return hook;
        },
      },
      {
        hookCollections: [
          { module: "libc.so", hooks: ["atoi"] },
          { objcClass: "NSURL", hooks: ["-init", "-path"] },
        ],
      },
      mergeSettings(defaultSettings, { javaStackTrace: true, installEarly: true }),
      "ios.yaml",
    );

    expect(warnSpy).not.toHaveBeenCalled();
    expect(result).toEqual([
      { method: "-init", hookSettings: DEFAULT_HOOK_SETTINGS },
      { method: "-path", hookSettings: DEFAULT_HOOK_SETTINGS },
    ]);
    expect(finalized).toEqual([DEFAULT_HOOK_SETTINGS, DEFAULT_HOOK_SETTINGS]);
  });
});
