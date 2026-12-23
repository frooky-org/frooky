import ObjC from "frida-objc-bridge";
import type { AgentContext } from "../shared/hook/agentContext";
import type { NativeHook } from "../shared/native/hook/nativeHook";
import type { NativeHookEvent } from "../shared/native/hook/nativeHookEvent";
import { NativeHookManager } from "../shared/native/hook/nativeHookManager";
import { NativeDecoderResolver } from "../shared/native/decoders/nativeDecoderResolver";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../shared/defaultValues";
import type { InputFrookyConfig } from "../shared/frookyConfig";
import type { FrookySettings } from "../shared/frookySettings";
import type { NativeHookDeclaration, ObjcHookDeclaration, SwiftHookDeclaration } from "../shared/hook/hookDeclaration";
import { normalizeKindHooks } from "../shared/hook/hookKind";
import { logger } from "../shared/logger";
import { iosHookKinds } from "./iosHookKinds";
import type { InputNativeHook } from "../shared/inputParsing/inputNativeHookCollection";
import { mergeSettings } from "../shared/inputParsing/inputSettings";
import type { InputTypes } from "../shared/inputParsing/inputTypes";
import { ObjcHookManager } from "./objc/hook/objcHookManager";
import { IOS_NATIVE_REGISTRY } from "./native/decoders/iosNativeRegistry";
import { SwiftHookManager } from "./swift/hook/swiftHookManager";
import { findTypeMethods } from "./swift/swiftMethodSymbols";
import { sleepMilliseconds } from "../shared/utils";

const settings: FrookySettings = { hookSettings: { ...DEFAULT_HOOK_SETTINGS }, decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS } };

const config = {
  hookCollections: [
    { objcClass: "NSURL", hooks: ["-initWithString:"], settings: { nativeStackTrace: true } },
    { module: "libsystem_c.dylib", hooks: ["atoi"] },
    { swiftClass: "MastgSwiftService", hooks: ["greet"] },
    { swiftStruct: "MastgTest", hooks: ["passString"], settings: { maxItems: 5 } },
    { swiftEnum: "MastgDirection", hooks: ["named(_:)"] },
    { objcClass: "NSUserDefaults", hooks: ["-setObject:forKey:"] },
  ],
} as InputFrookyConfig;

describe("iosHookKinds()", () => {
  let warnSpy: Mock;

  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it("has Objective-C, Swift and native hooks, each with its manager and descriptions", () => {
    const kinds = iosHookKinds();
    const agent = {} as AgentContext;

    expect(kinds.map(({ kind, name, hooksMethods }) => [kind, name, hooksMethods])).toEqual([
      ["objc", "Objective-C", true],
      ["swift", "Swift", true],
      ["native", "native", false],
    ]);
    expect(kinds[0].createManager(agent)).toBeInstanceOf(ObjcHookManager);
    expect(kinds[0].describeTarget({ objcClass: "NSURL", method: "-initWithString:" })).toBe("-[NSURL initWithString:]");
    expect(kinds[0].describeLookup({ objcClass: "NSURL*" })).toBe("Objective-C class matching 'NSURL*'");

    expect(kinds[1].createManager(agent)).toBeInstanceOf(SwiftHookManager);
    expect(kinds[1].describeTarget({ swiftType: "MastgTest", swiftKind: "struct", method: "passString" })).toBe("MastgTest.passString");
    expect(kinds[1].describeLookup({ swiftType: "Mastg*", swiftKind: "struct", method: "passString" })).toBe("Swift struct matching 'Mastg*'");

    expect(kinds[2].createManager(agent)).toBeInstanceOf(NativeHookManager);
  });

  it("resets javaStackTrace and installEarly on Objective-C and Swift hooks without a warning", () => {
    const [objcKind, swiftKind] = iosHookKinds();
    const unsupportedConfig: InputFrookyConfig = {
      settings: { javaStackTrace: true, installEarly: true, nativeStackTrace: true },
      hookCollections: [
        { objcClass: "NSURL", hooks: ["-initWithString:", "+URLWithString:"] },
        { swiftStruct: "MastgTest", hooks: ["passString", "passBool"] },
      ],
    };
    const mergedSettings = mergeSettings(settings, unsupportedConfig.settings);

    const objcHooks = normalizeKindHooks<ObjcHookDeclaration, any>(objcKind, unsupportedConfig, mergedSettings, "ios.yaml");
    const swiftHooks = normalizeKindHooks<SwiftHookDeclaration, any>(swiftKind, unsupportedConfig, mergedSettings, "ios.yaml");

    expect(objcHooks.map((hook) => hook.hookSettings)).toEqual([
      { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true },
      { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true },
    ]);
    expect(swiftHooks.map((hook) => hook.hookSettings)).toEqual([
      { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true },
      { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true },
    ]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("hands 'types' of the hook file on to the hooks of every kind", () => {
    const types: InputTypes = { NSData: { decoder: "hex" }, Credentials: { decoder: { fields: ["user"] } }, GLenum: ["int", { decoder: "hex" }] };
    const [objcHook, swiftHook, nativeHook] = iosHookKinds().map(
      (kind) =>
        normalizeKindHooks<any, any>(
          kind,
          {
            types,
            hookCollections: [
              { objcClass: "NSURL", hooks: ["-path"] },
              { swiftStruct: "MastgTest", hooks: ["passString"] },
              { module: "libGLESv2.dylib", hooks: [{ symbol: "glEnable", params: ["GLenum"] }] },
            ],
          },
          settings,
        )[0],
    );
    const settingsByType = { NSData: types.NSData, Credentials: types.Credentials, GLenum: { decoder: "hex" } };

    expect(objcHook.types.settings).toEqual(settingsByType);
    expect(swiftHook.settingsByType).toEqual(settingsByType);
    expect(nativeHook.params[0].settingsByType).toEqual({ GLenum: { decoder: "hex" } });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("normalizes Objective-C collections in order with collection settings over file settings", () => {
    const [objcKind] = iosHookKinds();
    const hooks = normalizeKindHooks<ObjcHookDeclaration, any>(objcKind, config, settings, "ios.yaml");

    expect(hooks.map((hook) => [hook.objcClass, hook.method, hook.hookSettings.nativeStackTrace])).toEqual([
      ["NSURL", "-initWithString:", true],
      ["NSUserDefaults", "-setObject:forKey:", DEFAULT_HOOK_SETTINGS.nativeStackTrace],
    ]);
  });

  it("normalizes Swift class, struct and enum collections in order with collection settings over file settings", () => {
    const [, swiftKind] = iosHookKinds();
    const hooks = normalizeKindHooks<SwiftHookDeclaration, any>(swiftKind, config, settings, "ios.yaml");

    expect(hooks.map((hook) => [hook.swiftKind, hook.swiftType, hook.method, hook.decoderSettings.maxItems])).toEqual([
      ["class", "MastgSwiftService", "greet", DEFAULT_BASE_DECODER_SETTINGS.maxItems],
      ["struct", "MastgTest", "passString", 5],
      ["enum", "MastgDirection", "named(_:)", DEFAULT_BASE_DECODER_SETTINGS.maxItems],
    ]);
  });
});

// A debug build has its code in MASTestApp.debug.dylib.
const appModules = () => Process.enumerateModules().filter(({ name }) => name.startsWith("MASTestApp"));

// A new hook only takes effect once no thread runs a JavaScript callback, so call until it fires.
async function untilHooked(call: () => void, fired: () => boolean): Promise<void> {
  while (!fired()) {
    call();
    await sleepMilliseconds(5);
  }
}

describe("native hooks of iOS", () => {
  const nativeKind = iosHookKinds().find(({ kind }) => kind === "native")!;
  const normalize = (hook: InputNativeHook, module = "Security"): NativeHookDeclaration[] =>
    normalizeKindHooks(nativeKind, { hookCollections: [{ module, hooks: [hook] }] }, settings);

  it("read a value declared as an enum of Apple's at its size and show its type", () => {
    const accessControl = { decoder: { bitmask: { kSecAccessControlBiometryAny: 2, kSecAccessControlPrivateKeyUsage: 0x40000000 } } };
    const [{ params, returns }] = normalize({
      symbol: "SecAccessControlCreateWithFlags",
      params: [["SecAccessControlCreateFlags", "flags", accessControl], "SecTrustResultType", "OSStatus"],
      returns: ["CFComparisonResult", { decoder: { constant: { kCFCompareLessThan: -1 } } }],
    });

    expect(params!.map(({ cType }) => cType)).toEqual(["uint64", "uint32", "int32_t"]);
    expect(new NativeDecoderResolver(params![0], IOS_NATIVE_REGISTRY).resolveDecoder().decode(ptr(0x40000002))).toEqual({
      type: "SecAccessControlCreateFlags",
      name: "flags",
      value: ["kSecAccessControlBiometryAny", "kSecAccessControlPrivateKeyUsage"],
    });
    expect(new NativeDecoderResolver(returns!, IOS_NATIVE_REGISTRY).resolveDecoder().decode(ptr(-1)).value).toBe("kCFCompareLessThan");
  });

  it("still don't know the size of any other name", () => {
    expect(normalize({ symbol: "f", params: ["MyAppMode"] })).toEqual([]);
  });

  // These need no compiled C code, so they also run on an iPhone without a jailbreak.
  describe("on a call", () => {
    // Without a jailbreak, Frida only sees the calls of `stat` that go through the import of the app, which is no longer
    // listed once it is hooked.
    const importOfStat = appModules()
      .flatMap((module) => module.enumerateImports())
      .find(({ name }) => name === "stat")!.slot!;

    // Hooks the function at an address like `stat`, with other `params` and `returns`.
    async function eventsAt(
      address: NativePointer,
      declared: Omit<InputNativeHook & object, "symbol">,
      call: () => void,
    ): Promise<NativeHookEvent[]> {
      const events: NativeHookEvent[] = [];
      const manager = nativeKind.createManager({ addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext);
      const [hooks] = await manager.resolveHooks(normalize({ symbol: "stat", ...declared }, "libsystem_kernel.dylib"));
      const hook = { ...((await hooks) as NativeHook[])[0], address };
      manager.registerHooks([hook]);
      try {
        await untilHooked(call, () => events.length > 0);
      } finally {
        manager.unregisterHooks([hook]);
      }
      return events;
    }

    it("change an argument and the return value of a function of the app", async () => {
      const passInt = appModules()
        .flatMap((module) => findTypeMethods(module, "MASTestApp.MastgAbiCatalog"))
        .find(({ name }) => name.startsWith("MASTestApp.MastgAbiCatalog.passInt("))!;
      const call = new NativeFunction(passInt.address, "int64", ["pointer"]);
      const object = ObjC.classes.NSObject.alloc().init().handle;
      let result = "";

      const declared = { params: [["CFTypeRef", "value", { set: null }]], returns: ["long", { set: 99 }] };
      const [event] = await eventsAt(passInt.address, declared, () => (result = String(call(object))));

      expect(event.argsIn![0].value).toBeNull();
      // The function returns its argument.
      expect(event.returnValue).toEqual({ type: "long", originalValue: "0", value: "99" });
      expect(result).toBe("99");
    });

    it("record the errno of a function of iOS that fails", async () => {
      const path = Memory.allocUtf8String("/no/such/file");
      const status = Memory.alloc(256);
      const stat = Process.getModuleByName("libsystem_kernel.dylib").getExportByName("stat");

      const declared = { params: [["const char *", "path"]], returns: ["int", { errno: true }] };
      const [event] = await eventsAt(stat, declared, () =>
        new NativeFunction(importOfStat.readPointer(), "int", ["pointer", "pointer"])(path, status),
      );

      expect(event.argsIn![0].value).toBe("/no/such/file");
      expect(event.returnValue).toEqual({ type: "int", value: -1, errno: { number: 2, name: "ENOENT", message: "No such file or directory" } });
    });
  });
});
