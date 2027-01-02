import ObjC from "frida-objc-bridge";
import Swift from "frida-swift-bridge";
import { conformsToProtocol, ContextDescriptor, getMetadata, metadataOf } from "frida-swift-bridge/abi";
import type { AgentContext } from "../../../shared/hook/agentContext";
import { DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS, DEFAULT_BASE_DECODER_SETTINGS } from "../../../shared/defaultValues";
import type { Resolution } from "../../../shared/hook/hookManager";
import { isWaiting } from "../../../shared/hook/hookManager";
import { normalizeInputSwiftParams } from "../../../shared/input/inputSwiftHookCollection";
import { readTypes } from "../../../shared/input/inputTypes";
import { logger } from "../../../shared/logger";
import { isInApp } from "../../appBundle";
import { clearSymbolCaches } from "../swiftMethodSymbols";
import { findSwiftProtocols, findSwiftTypes, typeNameSuffixes } from "../swiftRuntimeTypes";
import type { SwiftHook } from "./swiftHook";
import { describeSwiftHook } from "./swiftHook";
import { SwiftHookManager } from "./swiftHookManager";
import type { SwiftHookDeclaration } from "../../../shared/hook/hookDeclaration";
import type { ArgFilter, CallerFilter } from "../../../shared/frookySettings";
import { filteredCallCount } from "../../../shared/hook/hook";
import type { PlatformStackTrace } from "../../../shared/platformStackTrace";
import { sleepMilliseconds } from "../../../shared/utils";
import { SwiftHookEvent } from "./swiftHookEvent";
import { SwiftDecoderResolver } from "../decoders/framework/swiftDecoderResolver";
import { metadataOfType } from "../decoders/helpers/swiftValueTypes";
import { attachToPlainFunction, instanceFromJSNoJit } from "../swiftBridgeWorkarounds";
import { IosStackTrace } from "../../iosStackTrace";
import { cModuleUnavailableReason } from "../../../shared/gum/cModule";

// Frameworks that the target app doesn't load by itself, each with one of its types, those of the oldest iOS first. A
// framework stays loaded, so each test takes the next one.
const FRAMEWORK_TYPES = [
  "FamilyControls.FamilyControlsError",
  "MusicKit.MusicAuthorization",
  "Charts.BarMark",
  "WeatherKit.WeatherService",
  "NearbyInteraction.NIAlgorithmConvergenceStatus",
  "MatterSupport.MatterAddDeviceRequest",
  "TipKit.Tips",
  "WorkoutKit.WorkoutScheduler",
];

function unloadedFramework(): { swiftType: string; load: () => Module } {
  const canLoad = new NativeFunction(Module.getGlobalExportByName("dlopen_preflight"), "bool", ["pointer"]);
  for (let swiftType = FRAMEWORK_TYPES.shift(); swiftType !== undefined; swiftType = FRAMEWORK_TYPES.shift()) {
    const [name] = swiftType.split(".");
    const path = `/System/Library/Frameworks/${name}.framework/${name}`;
    if (Process.findModuleByName(name) !== null || !canLoad(Memory.allocUtf8String(path))) continue;
    return { swiftType, load: () => Module.load(path) };
  }
  throw new Error("All frameworks of this test are loaded already");
}

// Swift types in the iOS target app (tests/target-apps/ios/value-passing).
const TARGET_APP = "MASTestApp";
const SERVICE = `${TARGET_APP}.MastgSwiftService`;
const STRUCT = `${TARGET_APP}.MastgTest`;
const ENUM = `${TARGET_APP}.MastgDirection`;
const CHECKSUM = `${TARGET_APP}.MastgCrypto.Legacy.Checksum`;
// The compiler generates it for `Codable`, as a private enum.
const PRIVATE_ENUM = `${TARGET_APP}.DemoResult.CodingKeys`;
const stackTrace: PlatformStackTrace = { build: () => ({ java: [], native: [] }) };

function swiftHook(swiftType: string, method: string, overrides: Partial<SwiftHookDeclaration> = {}): SwiftHookDeclaration {
  return { swiftType, method, hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS, ...overrides };
}

async function resultsOf<T>(resolutions: Resolution<T>[]): Promise<T[]> {
  return Promise.all(
    resolutions.map(async (resolution) => {
      const result = await resolution;
      if (isWaiting(result)) throw new Error("expected a result, not a hook that waits for its type");
      return result;
    }),
  );
}

async function resolve(declaration: SwiftHookDeclaration): Promise<{ hooks: SwiftHook[] | null; warnings: string[] }> {
  const manager = new SwiftHookManager(stackTrace, {} as AgentContext);
  const warnSpy = spyOn(logger, "warn");
  try {
    const [hooks] = await resultsOf(await manager.resolveHooks([declaration]));
    return { hooks, warnings: warnSpy.mock.calls.map(([message]) => String(message)) };
  } finally {
    warnSpy.mockRestore();
  }
}

const targetsOf = (hooks: SwiftHook[] | null) => (hooks ?? []).map(describeSwiftHook).sort();

// A new hook only takes effect once no thread runs a JavaScript callback, so call until it fires.
async function untilHooked(call: () => void, fired: () => boolean): Promise<void> {
  while (!fired()) {
    call();
    await sleepMilliseconds(5);
  }
}

async function waitUntil(condition: () => boolean): Promise<void> {
  while (!condition()) await sleepMilliseconds(5);
}

const CATALOG = `${TARGET_APP}.MastgAbiCatalog`;

// int(1) to int(9) of MastgAbiCatalog: 0x0A0A0A0A0A0A0A01 to ...09.
const CATALOG_INT_1 = "723401728380766721";
const CATALOG_INTS = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((k) => (723401728380766720n + BigInt(k)).toString());
const SWIFT_APIS = `${TARGET_APP}.MastgSwiftApis`;

async function eventsOf(
  declaration: SwiftHookDeclaration,
  call: (address: NativePointer) => void,
  recorded: (events: SwiftHookEvent[]) => boolean = (events) => events.length > 0,
): Promise<SwiftHookEvent[]> {
  const events: SwiftHookEvent[] = [];
  const agent = { addEventToLog: (event: SwiftHookEvent) => events.push(event) } as unknown as AgentContext;
  const manager = new SwiftHookManager(IosStackTrace, agent);
  const warnSpy = spyOn(logger, "warn");
  let hooks: SwiftHook[] | null;
  let registered = 0;
  let warnings: string[];
  try {
    [hooks] = await resultsOf(await manager.resolveHooks([declaration]));
    if (hooks?.length) registered = manager.registerHooks(hooks);
  } finally {
    warnings = warnSpy.mock.calls.map(([message]) => String(message));
    warnSpy.mockRestore();
  }
  if (!hooks?.length) {
    throw new Error(`${declaration.swiftType} ${declaration.method} resolved to no hook: ${JSON.stringify(warnings)}`);
  }
  if (registered !== hooks.length) {
    throw new Error(`${declaration.swiftType} ${declaration.method} registered ${registered}/${hooks.length}: ${JSON.stringify(warnings)}`);
  }
  try {
    await untilHooked(
      () => call(hooks[0].address),
      () => recorded(events),
    );
  } finally {
    manager.unregisterHooks(hooks);
  }
  return events;
}

async function appCaller(type: string, name: string): Promise<() => void> {
  const [caller] = (await resolve(swiftHook(type, name))).hooks!;
  const call = new NativeFunction(caller.address, "int64", []);
  return () => call();
}

async function eventsOfCallers(declaration: SwiftHookDeclaration, callerNames: string[], callerType = CATALOG): Promise<SwiftHookEvent[]> {
  const callers: (() => void)[] = [];
  for (const name of callerNames) callers.push(await appCaller(callerType, name));
  const events = await eventsOf(
    declaration,
    () => callers.forEach((call) => call()),
    (events) => events.length >= callerNames.length,
  );
  return events.slice(-callerNames.length);
}

const valuesOf = (events: SwiftHookEvent[]) => events.map((event) => [(event.argsIn ?? []).map((arg) => arg.value), event.returnValue?.value]);

// The first call of a framework takes seconds in a Simulator that has just started.
const RECORD_TEST_TIMEOUT_MS = 40_000;

function describeEvent(event: SwiftHookEvent): string {
  const args = (event.argsIn ?? []).map((arg) => `${arg.name ? `${arg.name}=` : ""}${JSON.stringify(arg.value)}`).join(", ");
  const stack = event.stackTrace?.native.length ? " with a native stack trace" : "";
  return `${args} -> ${JSON.stringify(event.returnValue?.value)}${stack}`;
}

async function recordCalls(
  declarations: SwiftHookDeclaration[],
  methodName: string,
  call: (address: NativePointer) => void,
): Promise<{ hooks: number; events: string[]; logged: string[] }> {
  const events: SwiftHookEvent[] = [];
  const agent = { addEventToLog: (event: SwiftHookEvent) => events.push(event) } as unknown as AgentContext;
  const manager = new SwiftHookManager(IosStackTrace, agent);
  const hooks = (await resultsOf(await manager.resolveHooks(declarations)))
    .flat()
    .filter((hook): hook is SwiftHook => hook?.methodName === methodName);
  const logged: string[] = [];
  const errorSpy = spyOn(logger, "error");
  const warnSpy = spyOn(logger, "warn");
  try {
    manager.registerHooks(hooks);
    await untilHooked(
      () => call(hooks[0].address),
      () => events.length > 0,
    );
  } finally {
    manager.unregisterHooks(hooks);
    logged.push(...[...errorSpy.mock.calls, ...warnSpy.mock.calls].map(([message]) => String(message)));
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  }
  return { hooks: hooks.length, events: events.map(describeEvent).sort(), logged };
}

function smallString(text: string): [UInt64, UInt64] {
  let first = 0n;
  let second = (0xen << 60n) | (BigInt(text.length) << 56n);
  for (let i = 0; i < text.length; i++) {
    const byte = BigInt(text.charCodeAt(i));
    if (i < 8) first |= byte << BigInt(i * 8);
    else second |= byte << BigInt((i - 8) * 8);
  }
  return [uint64(first.toString()), uint64(second.toString())];
}

async function eventsOfApi(
  declaration: SwiftHookDeclaration,
  callerName: string,
  recorded: (event: SwiftHookEvent) => boolean,
): Promise<SwiftHookEvent[]> {
  const caller = await appCaller(SWIFT_APIS, callerName);
  return eventsOf(declaration, caller, (events) => events.some(recorded));
}

async function apiEvent(
  declaration: SwiftHookDeclaration,
  callerName: string,
  isCall: (event: SwiftHookEvent) => boolean,
): Promise<SwiftHookEvent | undefined> {
  return (await eventsOfApi(declaration, callerName, isCall)).find(isCall);
}

const canCompileCModule = cModuleUnavailableReason() === undefined;
// Without a jailbreak, frooky sees no calls that a library of iOS makes itself.
const itWithInterceptor = Process.codeSigningPolicy === "required" ? it.skip : it;
const firstArg = (event: SwiftHookEvent) => event.argsIn?.[0]?.value;

describe("SwiftHookManager", () => {
  it("runs in the target app, whose Swift types the tests hook (FRIDA_TEST_APP=value_passing.frooky.target.app)", () => {
    expect(Swift.available).toBe(true);
    expect(Process.findModuleByName(TARGET_APP)).not.toBeNull();
  });

  describe("resolveHooks()", () => {
    it("resolves every overload of a class's method by its name", async () => {
      const { hooks } = await resolve(swiftHook("MastgSwiftService", "greet"));

      expect(targetsOf(hooks)).toEqual([`${SERVICE}.greet(_:)`, `${SERVICE}.greet(_:times:)`]);
      for (const hook of hooks!) {
        expect([hook.swiftType, hook.swiftKind, hook.methodName, hook.methodType]).toEqual([SERVICE, "class", "greet", "instance"]);
        expect(hook.methodSymbol.startsWith(`${SERVICE}.greet(`)).toBeTruthy();
        expect(String(hook.mangledSymbol)).toMatch(/^\$s10MASTestApp17MastgSwiftServiceC5greet/);
        expect(hook.returns?.type).toBe("Swift.String");
      }
    });

    it("selects the overload with the declared argument labels, and names the arguments by them", async () => {
      const { hooks } = await resolve(swiftHook("MastgSwiftService", "greet(_:times:)"));

      expect(targetsOf(hooks)).toEqual([`${SERVICE}.greet(_:times:)`]);
      expect(hooks![0].params.map((param) => [param.type, param.name])).toEqual([
        ["Swift.String", undefined],
        ["Swift.Int", "times"],
      ]);
    });

    it("finds a type by its module-qualified name, and a class method as static", async () => {
      const manager = new SwiftHookManager(stackTrace, {} as AgentContext);

      const [version, authenticate] = await resultsOf(
        await manager.resolveHooks([swiftHook(SERVICE, "version"), swiftHook(SERVICE, "authenticate(user:password:)")]),
      );

      expect(version!.map((hook) => [describeSwiftHook(hook), hook.methodType, hook.params.length, hook.returns?.type])).toEqual([
        [`${SERVICE}.version()`, "static", 0, "Swift.Int"],
      ]);
      expect(authenticate![0].params.map((param) => [param.type, param.name])).toEqual([
        ["Swift.String", "user"],
        ["Swift.String", "password"],
      ]);
      expect(authenticate![0].returns?.type).toBe("Swift.Bool");
    });

    it("finds the static methods of a struct by their symbols", async () => {
      const { hooks } = await resolve(swiftHook("MastgTest", "passInt32"));

      expect(hooks!.map((hook) => [describeSwiftHook(hook), hook.swiftKind, hook.methodType, hook.returns?.type])).toEqual([
        [`${STRUCT}.passInt32(_:)`, "struct", "static", "Swift.Int32"],
      ]);
      expect(hooks![0].params.map((param) => param.type)).toEqual(["Swift.Int32"]);
      expect(String(hooks![0].mangledSymbol)).toMatch(/^\$s10MASTestApp9MastgTestV9passInt32/);
    });

    it("finds the static and instance methods of an enum", async () => {
      const manager = new SwiftHookManager(stackTrace, {} as AgentContext);

      const [named, turnedRight] = await resultsOf(
        await manager.resolveHooks([swiftHook("MastgDirection", "named(_:)"), swiftHook("MastgDirection", "turnedRight()")]),
      );

      expect(named!.map((hook) => [describeSwiftHook(hook), hook.methodType, hook.returns?.type])).toEqual([[`${ENUM}.named(_:)`, "static", ENUM]]);
      expect(turnedRight!.map((hook) => [describeSwiftHook(hook), hook.methodType, hook.params.length])).toEqual([
        [`${ENUM}.turnedRight()`, "instance", 0],
      ]);
    });

    it("finds a final class method by name and by its mangled symbol, also with the Mach-O `_`", async () => {
      const byName = await resolve(swiftHook("MastgSwiftService", "token"));
      const bySymbol = await resolve(swiftHook("MastgSwiftService", "$s10MASTestApp17MastgSwiftServiceC5tokenSSyF"));
      const byPrefixedSymbol = await resolve(swiftHook("MastgSwiftService", "_$s10MASTestApp17MastgSwiftServiceC5tokenSSyF"));

      expect(targetsOf(byName.hooks)).toEqual([`${SERVICE}.token()`]);
      expect(bySymbol.hooks!.map((hook) => [describeSwiftHook(hook), hook.mangledSymbol, hook.returns?.type])).toEqual([
        [`${SERVICE}.token()`, "$s10MASTestApp17MastgSwiftServiceC5tokenSSyF", "Swift.String"],
      ]);
      expect(byName.hooks![0].address).toEqual(bySymbol.hooks![0].address);
      expect(byPrefixedSymbol.hooks![0].address).toEqual(bySymbol.hooks![0].address);
    });

    it("resolves a struct's method by the mangled symbol of its hook by name", async () => {
      const byName = await resolve(swiftHook("MastgTest", "passString"));
      const mangledSymbol = byName.hooks![0].mangledSymbol;

      const bySymbol = await resolve(swiftHook("MastgTest", mangledSymbol));

      expect(targetsOf(bySymbol.hooks)).toEqual([`${STRUCT}.passString(_:)`]);
      expect(bySymbol.hooks![0].address).toEqual(byName.hooks![0].address);
    });

    it("finds a nested type by its qualified name or its end, and names it by its qualified name", async () => {
      const declaredNames = [CHECKSUM, "MastgCrypto.Legacy.Checksum", "Legacy.Checksum", "Checksum"];

      const resolved: string[][] = [];
      for (const name of declaredNames) resolved.push(targetsOf((await resolve(swiftHook(name, "of"))).hooks));

      expect(resolved).toEqual(declaredNames.map(() => [`${CHECKSUM}.of(_:)`]));
    });

    it("finds a method of a nested type by its mangled symbol", async () => {
      const byName = await resolve(swiftHook("Legacy.Checksum", "of"));

      const bySymbol = await resolve(swiftHook("Legacy.Checksum", byName.hooks![0].mangledSymbol));

      expect(targetsOf(bySymbol.hooks)).toEqual([`${CHECKSUM}.of(_:)`]);
      expect(bySymbol.hooks![0].address).toEqual(byName.hooks![0].address);
    });

    it("skips a method of an extension with a `where` clause, and says so", async () => {
      const encode = "$s10Foundation20PredicateExpressionsO5EqualVAASeRzSERzSeR_SER_rlE6encode2toys7Encoder_p_tKF";

      const { hooks, warnings } = await resolve(swiftHook("Foundation.PredicateExpressions.Equal", encode));

      expect(hooks).toBeNull();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("one of an extension with a `where` clause");
    });

    it("resolves Apple framework methods with resilient structs, Optionals, C option sets, and generics", async () => {
      const symKey = await resolve(swiftHook("CryptoKit.SymmetricKey", "init(size:)"));
      const urlInit = await resolve(swiftHook("Foundation.URL", "init(string:)"));
      const md5Init = await resolve(swiftHook("Insecure.MD5", "init()"));
      const md5Finalize = await resolve(swiftHook("Insecure.MD5", "finalize"));
      const dataWrite = await resolve(swiftHook("Foundation.Data", "write(to:options:)"));
      const hmac = await resolve(swiftHook("CryptoKit.HMAC", "authenticationCode(for:using:)"));
      const analyticsInit = await resolve(swiftHook("MastgSDK.MastgAnalytics", "init(apiKey:)"));
      const analyticsTrack = await resolve(swiftHook("MastgSDK.MastgAnalytics", "track(event:properties:)"));
      const vaultStore = await resolve(swiftHook("MastgSDK.MastgTokenVault", "store(token:account:)"));

      expect(symKey.hooks!.map((h) => [describeSwiftHook(h), h.returns?.type])).toEqual([
        ["CryptoKit.SymmetricKey.init(size:)", "CryptoKit.SymmetricKey"],
      ]);
      expect(urlInit.hooks![0].params.map((p) => [p.type, p.name])).toEqual([["Swift.String", "string"]]);
      expect(urlInit.hooks![0].returns?.type).toBe("Swift.Optional<Foundation.URL>");
      expect([...(md5Init.hooks ?? []), ...(md5Finalize.hooks ?? [])].map((h) => [describeSwiftHook(h), h.returns?.type])).toEqual([
        ["CryptoKit.Insecure.MD5.init()", "CryptoKit.Insecure.MD5"],
        ["CryptoKit.Insecure.MD5.finalize()", "CryptoKit.Insecure.MD5Digest"],
        // For the calls through the protocol HashFunction.
        ["CryptoKit.Insecure.MD5.finalize()", "A.Digest"],
      ]);
      expect(dataWrite.hooks!.map((h) => [describeSwiftHook(h), h.throws])).toEqual([["Foundation.Data.write(to:options:)", true]]);
      expect(targetsOf(hmac.hooks)).toContain("CryptoKit.HMAC.authenticationCode(for:using:)");
      expect([targetsOf(analyticsInit.hooks), targetsOf(analyticsTrack.hooks), targetsOf(vaultStore.hooks)]).toEqual([
        ["MastgSDK.MastgAnalytics.init(apiKey:)"],
        ["MastgSDK.MastgAnalytics.track(event:properties:)"],
        ["MastgSDK.MastgTokenVault.store(token:account:)"],
      ]);
    });

    it("skips a method with another number of params than it takes", async () => {
      const params = normalizeInputSwiftParams(
        [
          ["Swift.Int32", "a"],
          ["Swift.Int32", "b"],
        ],
        DEFAULT_DECODER_SETTINGS,
      );

      const { hooks, warnings } = await resolve(swiftHook("MastgTest", "passInt32", { params }));

      expect(hooks).toBeNull();
      expect(warnings[0]).toContain("2 params declared, but the method takes 1 (without self)");
    });

    it("hooks only the overload its params select, and decodes them as the symbol's types", async () => {
      const number = normalizeInputSwiftParams([["Int", "number"]], DEFAULT_DECODER_SETTINGS);
      const text = normalizeInputSwiftParams([["String", "text"]], DEFAULT_DECODER_SETTINGS);

      const all = await resolve(swiftHook("MastgSwiftService", "format(_:)"));
      const one = await resolve(swiftHook("MastgSwiftService", "format(_:)", { params: text }));
      const other = await resolve(swiftHook("MastgSwiftService", "format(_:)", { params: number }));

      const describeHooks = (hooks: SwiftHook[] | null) =>
        [...(hooks ?? [])]
          .sort((a, b) => a.methodSymbol.localeCompare(b.methodSymbol))
          .map((hook) => [hook.methodSymbol, hook.params.map((param) => [param.type, param.name])]);
      expect(describeHooks(all.hooks)).toEqual([
        [`${SERVICE}.format(Swift.Int) -> Swift.String`, [["Swift.Int", undefined]]],
        [`${SERVICE}.format(Swift.String) -> Swift.String`, [["Swift.String", undefined]]],
      ]);
      expect(describeHooks(one.hooks)).toEqual([[`${SERVICE}.format(Swift.String) -> Swift.String`, [["Swift.String", "text"]]]]);
      expect(describeHooks(other.hooks)).toEqual([[`${SERVICE}.format(Swift.Int) -> Swift.String`, [["Swift.Int", "number"]]]]);
      expect([...all.warnings, ...one.warnings, ...other.warnings]).toEqual([]);
    });

    it("warns about params that no method takes, with the types each one takes", async () => {
      const flag = normalizeInputSwiftParams([["Bool", "flag"]], DEFAULT_DECODER_SETTINGS);

      const { hooks, warnings } = await resolve(swiftHook("MastgSwiftService", "format(_:)", { params: flag }));

      expect(hooks).toBeNull();
      expect(warnings.filter((warning) => warning.startsWith("Skipping")).sort()).toEqual([
        `Skipping '${SERVICE}.format(Swift.Int) -> Swift.String' for the overload (Bool): param 1 'flag' is declared as 'Bool', but the method takes 'Swift.Int'`,
        `Skipping '${SERVICE}.format(Swift.String) -> Swift.String' for the overload (Bool): param 1 'flag' is declared as 'Bool', but the method takes 'Swift.String'`,
      ]);
    });

    it("names a param by its argument label unless the param declares a name", async () => {
      const params = normalizeInputSwiftParams(["String", { type: "String", name: "secret", settings: { maxLength: 3 } }], DEFAULT_DECODER_SETTINGS);

      const { hooks } = await resolve(swiftHook("MastgSwiftService", "authenticate(user:password:)", { params }));

      expect(hooks![0].params.map((param) => [param.type, param.name, param.direction, param.settings.maxLength])).toEqual([
        ["Swift.String", "user", "in", DEFAULT_DECODER_SETTINGS.maxLength],
        ["Swift.String", "secret", "in", 3],
      ]);
    });

    it("waits for a type that isn't loaded, and warns that it does", async () => {
      const manager = new SwiftHookManager(stackTrace, {} as AgentContext);
      const warnSpy = spyOn(logger, "warn");

      const [resolution] = await manager.resolveHooks([swiftHook("FrookyTypeThatIsNeverLoaded", "anything")]);
      const messages = warnSpy.mock.calls.map(([message]) => String(message));
      warnSpy.mockRestore();

      expect(isWaiting(await resolution)).toBeTruthy();
      expect(messages).toEqual([
        "No loaded Swift type matches 'FrookyTypeThatIsNeverLoaded': its hooks wait until a module that has it loads. Check its name if the app has loaded it already.",
      ]);
    });

    const MISSING_METHOD = "frookyMethodThatDoesNotExist";

    it("resolves a type once the module that has it loads", async () => {
      const framework = unloadedFramework();
      const manager = new SwiftHookManager(stackTrace, {} as AgentContext);
      const warnSpy = spyOn(logger, "warn");
      let messages: string[];
      try {
        // As for a parameter of another hook.
        expect(metadataOfType(framework.swiftType)).toBeUndefined();
        const [resolution] = await manager.resolveHooks([swiftHook(framework.swiftType, MISSING_METHOD)]);
        const result = await resolution;
        if (!isWaiting(result)) throw new Error(`expected the hook to wait for ${framework.swiftType}`);
        framework.load();

        expect(await result.waiting).toBeNull();
        expect(metadataOfType(framework.swiftType)).toBeDefined();
      } finally {
        messages = warnSpy.mock.calls.map(([message]) => String(message));
        warnSpy.mockRestore();
      }
      expect(messages[messages.length - 1]).toContain(`No hookable method of Swift type '${framework.swiftType}' matches ${MISSING_METHOD}`);
    });

    it("finds the types of a module that loaded after the types were indexed, with no hook waiting for it", async () => {
      expect((await resolve(swiftHook("MastgTest", "passInt32"))).hooks).not.toBeNull();
      const framework = unloadedFramework();
      expect(metadataOfType(framework.swiftType)).toBeUndefined();
      framework.load();

      const { hooks, warnings } = await resolve(swiftHook(framework.swiftType, MISSING_METHOD));

      expect(hooks).toBeNull();
      expect(metadataOfType(framework.swiftType)).toBeDefined();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`No hookable method of Swift type '${framework.swiftType}' matches ${MISSING_METHOD}`);
    });

    it("installs no hooks in an app without Swift, until it loads a library that has some", async () => {
      const { findModuleByName } = Process;
      const moduleSpy = spyOn(Process, "findModuleByName").mockImplementation((name) =>
        name === "libswiftCore.dylib" ? null : findModuleByName(name),
      );
      const before = await resolve(swiftHook(STRUCT, "passInt32")).finally(() => moduleSpy.mockRestore());

      const after = await resolve(swiftHook(STRUCT, "passInt32"));

      expect([before.hooks, before.warnings]).toEqual([null, ["The Swift runtime isn't available: 1 Swift hook not installed"]]);
      expect([targetsOf(after.hooks), after.warnings]).toEqual([[`${STRUCT}.passInt32(_:)`], []]);
    });

    it("finds classes, structs and enums by one pattern, and names each with its kind", async () => {
      const { hooks } = await resolve(swiftHook(`${TARGET_APP}.Mastg*`, "*a*"));

      const kinds = new Map(hooks!.map((hook) => [hook.swiftType, hook.swiftKind]));
      expect([SERVICE, STRUCT, ENUM].map((type) => kinds.get(type))).toEqual(["class", "struct", "enum"]);
    });

    it("matches wildcard type patterns on qualified and suffix names", async () => {
      const foundationUrls = await resolve(swiftHook("Foundation.URL*", "init(string:)"));
      const checksums = await resolve(swiftHook("*Checksum", "of"));

      expect(targetsOf(foundationUrls.hooks)).toEqual(["Foundation.URL.init(string:)", "Foundation.URLComponents.init(string:)"]);
      expect(targetsOf(checksums.hooks)).toEqual([`${CHECKSUM}.of(_:)`]);
    });

    it("installs mangled-symbol and concrete type hooks before wildcard type groups when laterHooks is given", async () => {
      const manager = new SwiftHookManager(stackTrace, {} as AgentContext);
      const infoSpy = spyOn(logger, "info");
      let resolved: (SwiftHook[] | null)[] = [];
      try {
        const resolutions = await manager.resolveHooks(
          [
            swiftHook("*Checksum", "of"),
            swiftHook("MastgTest", "passInt32"),
            swiftHook("MastgSwiftService", "$s10MASTestApp17MastgSwiftServiceC5tokenSSyF"),
          ],
          undefined,
          { wanted: () => true, installed: () => {}, onRemoved: () => {} },
        );
        resolved = await resultsOf(resolutions);
        const hookedLogs = infoSpy.mock.calls.map(([msg]) => String(msg)).filter((msg) => msg.startsWith("Hooked "));
        expect(hookedLogs).toEqual([`Hooked ${SERVICE}.token()`, `Hooked ${STRUCT}.passInt32(_:)`, `Hooked ${CHECKSUM}.of(_:)`]);
        for (const hooks of resolved) {
          expect(manager.registerHooks(hooks!)).toBe(hooks!.length);
        }
        expect(infoSpy.mock.calls.map(([msg]) => String(msg)).filter((msg) => msg.startsWith("Hooked "))).toHaveLength(3);
      } finally {
        infoSpy.mockRestore();
        manager.unregisterHooks(resolved.flatMap((hooks) => hooks ?? []));
      }
    });
  });

  describe("typeNameSuffixes()", () => {
    it("lists the qualified name and each shorter one down to the type's own name", () => {
      expect(typeNameSuffixes("CryptoKit.Insecure.MD5")).toEqual(["CryptoKit.Insecure.MD5", "Insecure.MD5", "MD5"]);
      expect(typeNameSuffixes("MyApp.LoginViewModel")).toEqual(["MyApp.LoginViewModel", "LoginViewModel"]);
    });
  });

  describe("events", () => {
    it("records one event when __allocating_init delegates to init on an unoptimized class", async () => {
      const [boxFn] = (await resolve(swiftHook("MastgTest", "box"))).hooks!;
      const makeBox = new NativeFunction(boxFn.address, "pointer", []);

      const events = await eventsOf(swiftHook("MastgBox", "init(value:)"), () => makeBox());

      expect(events).toHaveLength(1);
      expect([events[0].argsIn, typeof events[0].objectId]).toEqual([[{ type: "Swift.Int", name: "value", value: 7 }], "string"]);
    });

    it("records the objectId of an instance method's self, in x20", async () => {
      const [callBoxEcho] = (await resolve(swiftHook(CATALOG, "callBoxEcho"))).hooks!;
      const call = new NativeFunction(callBoxEcho.address, "int64", []);

      const events = await eventsOf(swiftHook("MastgBox", "echo"), () => call());

      expect([events[0].argsIn, events[0].returnValue]).toEqual([
        [{ type: "Swift.Int", value: CATALOG_INT_1 }],
        { type: "Swift.Int", value: CATALOG_INT_1 },
      ]);
      expect(events[0].methodType).toBe("instance");
      expect(typeof events[0].objectId).toBe("string");
    });

    it("records an inherited method only for instances of the named class", async () => {
      const [parent, child] = ["MastgObjcTest", "MastgObjcChild"].map((name) => ObjC.classes[name].alloc().init());
      const events = await eventsOf(swiftHook(`${TARGET_APP}.MastgObjcChild`, "receiveInt"), () => {
        parent.receiveInt_(1);
        child.receiveInt_(2);
      });

      const { swiftType, objectClass, argsIn, objectId } = events[0];
      expect([swiftType, objectClass, argsIn![0].value, objectId]).toEqual([`${TARGET_APP}.MastgObjcChild`, undefined, 2, String(child.handle)]);
    });

    it("records every overload that an object of the class has, also inherited ones, but none of the calls on other classes", async () => {
      const [secureStore, baseStore] = ["MastgSecureStore", "MastgBaseStore"].map((name) => `${TARGET_APP}.${name}`);
      const callSave = await appCaller(secureStore, "callSave");
      const { hooks, warnings } = await resolve(swiftHook(secureStore, "save"));

      const events = await eventsOf(swiftHook(secureStore, "save"), callSave, (events) => events.length >= 3);

      const targets = hooks!.map(({ methodSymbol, receivers, codeType }) => [methodSymbol, receivers && codeType] as const);
      expect(targets.sort(([a], [b]) => a.localeCompare(b))).toEqual([
        [`${baseStore}.save(_: Swift.String, value: Swift.Int) -> Swift.Int`, baseStore],
        [`${secureStore}.save(Swift.Bool) -> Swift.Int`, undefined],
        [`${secureStore}.save(Swift.String) -> Swift.Int`, undefined],
      ]);
      expect(warnings).toEqual([`Skipping 'save(all:)': '${secureStore}' inherits this static method from '${baseStore}': hook it there.`]);
      expect(events.slice(-3).map((event) => [event.swiftType, event.objectClass, event.argsIn!.map(({ value }) => value)])).toEqual([
        [secureStore, undefined, ["text"]],
        [secureStore, undefined, ["key", 2]],
        [secureStore, undefined, [true]],
      ]);
    });

    // The type of the hook file of each event, the type that the method was called on if it is another one, and the first argument.
    async function recordedBy(swiftType: string, method: string, call: () => void, count: number, includeSubclasses = false): Promise<string[]> {
      const events = await eventsOf(swiftHook(swiftType, method, { includeSubclasses }), call, (events) => events.length >= count);
      const short = (name?: string) => name?.replaceAll(/(MASTestApp|CryptoKit|Swift|Foundation)\./g, "");
      const recorded = events.map(({ swiftType, swiftKind, objectClass, argsIn, objectId }) => {
        const called = `${swiftKind} ${short(swiftType)}${objectClass ? ` on ${short(objectClass)}` : ""}`;
        return `${called}(${JSON.stringify(argsIn?.[0]?.value)})${objectId ? "" : " without object"}`;
      });
      return [...new Set(recorded)].sort();
    }

    describe("of classes that extend each other", () => {
      const [baseStore, secureStore] = ["MastgBaseStore", "MastgSecureStore"].map((name) => `${TARGET_APP}.${name}`);

      it("name the class of the object, also of one that only inherits the method", async () => {
        const callSave = await appCaller(secureStore, "callSave");

        // The version of MastgSecureStore calls `super` with `true` too.
        expect(await recordedBy(baseStore, "save(_:)", callSave, 3)).toEqual([
          "class MastgBaseStore on MastgNumberStore(true)",
          "class MastgBaseStore on MastgSecureStore(1.5)",
          "class MastgBaseStore on MastgSecureStore(true)",
        ]);
      });

      it("are also those of the subclasses' versions with includeSubclasses, but only of the methods that they override", async () => {
        const callSave = await appCaller(secureStore, "callSave");
        const { hooks } = await resolve(swiftHook(baseStore, "save(_:)", { includeSubclasses: true }));

        expect(new Set(hooks!.map(({ swiftType }) => swiftType))).toEqual(new Set([baseStore]));
        expect(hooks!.map(({ implementingType, params }) => `${implementingType} ${params[0].type}`).sort()).toEqual([
          `${baseStore} Swift.Bool`,
          `${baseStore} Swift.Double`,
          `${secureStore} Swift.Bool`,
        ]);
        const declaration = swiftHook(baseStore, "save(_:)", { includeSubclasses: true });
        const events = await eventsOf(declaration, callSave, (events) => events.length >= 3);
        // The version of MastgSecureStore returns one more than that of `super`, whose call isn't recorded again.
        const recorded = events.map(({ objectClass, argsIn, returnValue }) => `${objectClass}: ${argsIn![0].value} = ${returnValue!.value}`);
        expect([...new Set(recorded)].sort()).toEqual([
          `${TARGET_APP}.MastgNumberStore: true = 1`,
          `${secureStore}: 1.5 = 1`,
          `${secureStore}: true = 2`,
        ]);
      });

      it("name the class of the object for a pattern, which finds inherited methods too", async () => {
        const callSave = await appCaller(secureStore, "callSave");

        for (const pattern of [`${TARGET_APP}.MastgNumber*`, "MastgNum*Store"]) {
          expect(await recordedBy(pattern, "save(_:value:)", callSave, 1)).toEqual([`class MastgNumberStore("key")`]);
        }
        expect(await recordedBy(`${TARGET_APP}.MastgNumberStore`, "save*", callSave, 3)).toEqual([
          `class MastgNumberStore("key")`,
          "class MastgNumberStore(4)",
          "class MastgNumberStore(true)",
        ]);
      });

      it("are recorded once if a pattern matches the superclass too", async () => {
        const callSave = await appCaller(secureStore, "callSave");
        const { hooks } = await resolve(swiftHook(`${TARGET_APP}.Mastg*Store`, "save(_:value:)"));

        expect(hooks!.map(({ swiftType, receivers }) => [swiftType, receivers])).toEqual([[baseStore, undefined]]);
        expect(await recordedBy(`${TARGET_APP}.Mastg*Store`, "save(_:value:)", callSave, 2)).toEqual([
          `class MastgBaseStore on MastgNumberStore("key")`,
          `class MastgBaseStore on MastgSecureStore("key")`,
        ]);
      });
    });

    describe("of a protocol", () => {
      const TOKEN_STORE = `${TARGET_APP}.MastgTokenStore`;
      const storesCaller = (name: string) => appCaller(`${TARGET_APP}.MastgTokenStores`, name);

      it("are those of every type that implements it, also of an inherited method, but not those of other classes", async () => {
        const callSave = await storesCaller("callSave");

        const recorded = await recordedBy(TOKEN_STORE, "save(_:)", callSave, 6);

        expect(recorded).toEqual([
          `protocol MastgTokenStore on MastgSecureCache("token")`,
          `protocol MastgTokenStore on MastgTokenCache("token")`,
          `protocol MastgTokenStore on MastgTokenFile("token") without object`,
          `protocol MastgTokenStore on MastgTokenKind("token") without object`,
          `protocol MastgTokenStore on MastgTokenList<Int>("token") without object`,
          `protocol MastgTokenStore on URL("token") without object`,
        ]);
        expect(await recordedBy("MastgTokenStore", "sav*", callSave, 6)).toEqual(recorded);
        // The type arguments of the call don't make it another type.
        expect(await recordedBy(`${TARGET_APP}.MastgTokenList`, "save", callSave, 1)).toEqual([`struct MastgTokenList<Int>("token") without object`]);
      });

      it("are for a pattern only those of methods that it has, and not of others of the types that implement it", async () => {
        const { hooks } = await resolve(swiftHook(TOKEN_STORE, "*"));

        expect([...new Set(hooks!.map(({ methodName }) => methodName))].sort()).toEqual(["limit", "merged", "refresh", "save", "upload"]);
      });

      it("are also those that run its own code, with the type that uses it", async () => {
        const [callRefresh, callLimit] = [await storesCaller("callRefresh"), await storesCaller("callLimit")];

        expect(await recordedBy(TOKEN_STORE, "refresh", callRefresh, 6)).toEqual([
          `protocol MastgTokenStore on MastgSecureCache("token")`,
          `protocol MastgTokenStore on MastgTokenCache("token")`,
          `protocol MastgTokenStore on MastgTokenFile("token") without object`,
          `protocol MastgTokenStore on MastgTokenKind("token") without object`,
          `protocol MastgTokenStore on MastgTokenList<Int>("token") without object`,
          `protocol MastgTokenStore on URL("token") without object`,
        ]);
        expect(await recordedBy(TOKEN_STORE, "limit(_:)", callLimit, 6)).toEqual([
          "protocol MastgTokenStore on MastgSecureCache(3) without object",
          "protocol MastgTokenStore on MastgTokenCache(3) without object",
          "protocol MastgTokenStore on MastgTokenFile(3) without object",
          "protocol MastgTokenStore on MastgTokenKind(3) without object",
          "protocol MastgTokenStore on MastgTokenList<Int>(3) without object",
          "protocol MastgTokenStore on URL(3) without object",
        ]);
      });

      it("don't name the type that has the code, which tells their hooks apart in the records and in the log", async () => {
        const { hooks } = await resolve(swiftHook(TOKEN_STORE, "save(_:)"));
        const types = ["Cache", "SecureCache", "TokenFile", "TokenKind", "TokenList"].map((name) => `${TARGET_APP}.Mastg${name}`);
        const withCode = ["Foundation.URL", ...types];

        const records = hooks!.map((hook) => SwiftHookEvent.targetOf(hook));
        expect(new Set(records.map(({ swiftType }) => swiftType))).toEqual(new Set([TOKEN_STORE]));
        expect(records.map(({ implementingClass }) => implementingClass!).sort()).toEqual(withCode);
        expect(targetsOf(hooks)).toEqual(withCode.map((type) => `${TOKEN_STORE}.save(_:) (in ${type})`));

        const events = await eventsOf(swiftHook(TOKEN_STORE, "save(_:)"), await storesCaller("callSave"), (events) => events.length >= 6);
        const fields = new Set(events.flatMap((event) => Object.keys(JSON.parse(event.toJsonText(true)))));
        expect([...fields].filter((field) => field.endsWith("Class"))).toEqual(["objectClass"]);
      });

      it("are those of one type if the hook file names a type that uses the code of its protocol", async () => {
        const [callRefresh, callLimit, callRevoke] = [
          await storesCaller("callRefresh"),
          await storesCaller("callLimit"),
          await storesCaller("callRevoke"),
        ];

        expect(await recordedBy(`${TARGET_APP}.MastgTokenCache`, "refresh(_:)", callRefresh, 2)).toEqual([
          `class MastgTokenCache on MastgSecureCache("token")`,
          `class MastgTokenCache("token")`,
        ]);
        expect(await recordedBy(`${TARGET_APP}.MastgTokenList`, "refresh", callRefresh, 1)).toEqual([
          `struct MastgTokenList<Int>("token") without object`,
        ]);
        expect(await recordedBy(`${TARGET_APP}.MastgTokenFile`, "refresh", callRefresh, 1)).toEqual([
          `struct MastgTokenFile("token") without object`,
        ]);
        expect(await recordedBy(`${TARGET_APP}.MastgTokenKind`, "limit", callLimit, 1)).toEqual(["enum MastgTokenKind(3) without object"]);
        // Of a protocol that only a class can implement.
        expect(await recordedBy(`${TARGET_APP}.MastgTokenCache`, "revoke", callRevoke, 1)).toEqual([
          `class MastgTokenCache on MastgSecureCache("token")`,
        ]);
      });

      it("have the values of the type that implements it, and the result of an async method", async () => {
        const [callMerged, callUpload] = [await storesCaller("callMerged"), await storesCaller("callUpload")];
        const shown = (events: SwiftHookEvent[]) => events.map(({ objectClass, argsIn, returnValue }) => [objectClass, argsIn![0], returnValue]);

        const merged = await eventsOf(swiftHook(TOKEN_STORE, "merged(with:)"), callMerged, (events) => events.length >= 2);
        const uploaded = await eventsOf(swiftHook(TOKEN_STORE, "upload(_:)"), callUpload);

        const file = { type: `${TARGET_APP}.MastgTokenFile`, value: { path: "keys" } };
        expect(shown(merged)[0]).toEqual([`${TARGET_APP}.MastgTokenFile`, { ...file, name: "with" }, file]);
        expect([merged[1].objectClass, merged[1].argsIn![0].name]).toEqual([`${TARGET_APP}.MastgTokenCache`, "with"]);
        expect(shown(uploaded)[0]).toEqual([
          `${TARGET_APP}.MastgTokenFile`,
          { type: "Swift.String", value: "token" },
          { type: "Swift.Int", value: 5 },
        ]);
      });
    });

    describe("of a build for release, without the names of the app's functions", () => {
      const STATUS = `${TARGET_APP}.Status`;
      let symbolsSpy: { mockRestore: () => void };
      let callTokens: (() => void) | undefined;

      beforeEach(async () => {
        callTokens ??= await appCaller(`${TARGET_APP}.MastgTokenStores`, "callTokens");
        clearSymbolCaches();
        const { enumerateSymbols, enumerateExports } = Module.prototype;
        const isStripped = (module: Module) => isInApp(module.base);
        const spies = [
          spyOn(Module.prototype, "enumerateSymbols").mockImplementation(function (this: Module) {
            return isStripped(this) ? [] : enumerateSymbols.call(this);
          }),
          spyOn(Module.prototype, "enumerateExports").mockImplementation(function (this: Module) {
            return isStripped(this) ? [] : enumerateExports.call(this);
          }),
        ];
        symbolsSpy = { mockRestore: () => spies.forEach((spy) => spy.mockRestore()) };
      });

      afterEach(() => {
        symbolsSpy.mockRestore();
        clearSymbolCaches();
      });

      // Calls the function of the type once with each list of arguments, as code does that only knows the
      // protocol: with `self` in x20.
      async function eventsThrough(
        protocolName: string,
        declaration: SwiftHookDeclaration,
        self: NativePointer,
        calls: (string | UInt64 | number)[][],
        returns: any = "int64",
      ): Promise<SwiftHookEvent[]> {
        const { hooks } = await resolve(declaration);
        const type = metadataOf(Swift.type(declaration.swiftType)!);
        const protocol = findSwiftProtocols(protocolName)[0].descriptor;
        const table = conformsToProtocol(type, new ContextDescriptor(protocol))!;
        const setsSelf = Interceptor.attach(hooks![0].address, function () {
          (this.context as unknown as Record<string, NativePointer>).x20 = self;
        });
        const call = new NativeFunction(hooks![0].address, returns, [...calls[0].map(() => "uint64"), "pointer", "pointer"] as any) as any;
        try {
          const events = await eventsOf(
            declaration,
            () => calls.forEach((args) => call(...args, type.handle, table)),
            (events) => events.length >= calls.length,
          );
          return events.slice(-calls.length);
        } finally {
          setsSelf.detach();
        }
      }

      it("records the calls through a protocol of a library, without a symbol", async () => {
        const [event] = await eventsThrough("Swift.Hashable", swiftHook(STATUS, "_rawHashValue(seed:)"), Memory.alloc(8), [[uint64(7)]]);

        expect([event.swiftType, event.swiftKind, event.objectClass, event.symbol, event.objectId]).toEqual([
          STATUS,
          "enum",
          undefined,
          undefined,
          undefined,
        ]);
        expect([event.argsIn, event.returnValue?.type]).toEqual([[{ type: "Swift.Int", name: "seed", value: 7 }], "Swift.Int"]);
      });

      it("records an initializer that a protocol declares, with the value that it returns", async () => {
        const declaration = swiftHook(PRIVATE_ENUM, "init(stringValue:)");

        const texts = ["demoId", "other"].map(smallString);

        const [event, withoutCase] = await eventsThrough("Swift.CodingKey", declaration, NULL, texts, Array(4).fill("uint64"));

        expect([event.swiftType, event.argsIn]).toEqual([PRIVATE_ENUM, [{ type: "Swift.String", name: "stringValue", value: "demoId" }]]);
        expect([event.returnValue, withoutCase.returnValue]).toEqual(
          ["demoId", null].map((value) => ({ type: `Swift.Optional<${PRIVATE_ENUM}>`, value })),
        );
      });

      it("finds them by the type, a pattern of types or methods, and the protocol", async () => {
        const encodeOf = async (swiftType: string, method = "encode(to:)") => targetsOf((await resolve(swiftHook(swiftType, method))).hooks);

        expect(await encodeOf(`${TARGET_APP}.DemoResult`)).toEqual([`${TARGET_APP}.DemoResult.encode(to:)`]);
        expect(await encodeOf(`${TARGET_APP}.*`)).toEqual([`${TARGET_APP}.DemoResult.encode(to:)`, `${STATUS}.encode(to:)`]);
        expect(await encodeOf(STATUS, "*")).toEqual(
          ["_rawHashValue(seed:)", "encode(to:)", "hash(into:)", "init(from:)", "init(rawValue:)"].map((method) => `${STATUS}.${method}`),
        );
        expect(await encodeOf("SwiftUI.App", "init()")).toContain(`SwiftUI.App.init() (in ${TARGET_APP}.MASTestAppApp)`);
      });

      it("records an async method, with the associated type that it returns", async () => {
        const stream = `${TARGET_APP}.MastgTokenStream`;
        // In any order, as several loops can run at once until the hook takes effect.
        const values = ["first", null];

        const events = await eventsOf(swiftHook(stream, "next()"), callTokens!, (events) =>
          values.every((value) => events.some(({ returnValue }) => returnValue?.value === value)),
        );

        const shown = events.map(({ swiftType, symbol, returnValue }) => JSON.stringify([swiftType, symbol ?? "no symbol", returnValue]));
        expect([...new Set(shown)].sort()).toEqual(
          values.map((value) => JSON.stringify([stream, "no symbol", { type: "Swift.Optional<Swift.String>", value }])).sort(),
        );
      });

      it("warns about a method that no protocol of a library declares", async () => {
        const { hooks, warnings } = await resolve(swiftHook(SERVICE, "greet"));

        expect(hooks).toEqual(null);
        expect(warnings.join()).toContain("has no Swift symbols");
      });
    });

    it("hooks the method itself if it has a name", async () => {
      const { hooks } = await resolve(swiftHook(`${TARGET_APP}.DemoResult`, "encode(to:)"));

      expect(hooks![0].codeType).toEqual(`${TARGET_APP}.DemoResult`);
      expect(hooks!.filter(({ witnessReceiver }) => witnessReceiver)).toEqual([]);
    });

    it("records the code that CryptoKit has in a protocol, with the types that only the call knows", async () => {
      const [callMD5, callSHA256] = [await appCaller(SWIFT_APIS, "callMD5"), await appCaller(SWIFT_APIS, "callSHA256")];

      const [hash] = await eventsOf(swiftHook("CryptoKit.SHA256", "hash(data:)"), callSHA256);
      const updates = await recordedBy("CryptoKit.Insecure.MD5", "update", callMD5, 1);

      expect([hash.swiftType, hash.objectClass, hash.methodType]).toEqual(["CryptoKit.SHA256", undefined, "static"]);
      expect([hash.argsIn, hash.returnValue]).toEqual([
        [{ type: "Foundation.Data", name: "data", value: "frooky" }],
        { type: "CryptoKit.SHA256Digest", value: "0xe710c5b88dc209bb723ca261d2a1828cc1089fd23f9f81e92a079e0111219afc" },
      ]);
      // The `update(data:)` of the protocol calls the `update(bufferPointer:)` of the type, which isn't recorded again.
      expect(updates).toEqual([`struct Insecure.MD5("frooky") without object`]);
    });

    // SHA256.hash(data:) calls `finalize()` through the protocol, and CryptoKit runs a copy of its code then.
    itWithInterceptor("records the calls through a protocol that don't run the method itself, like the other ones and only once", async () => {
      const calls = { "CryptoKit.SHA256": "callSHA256", "CryptoKit.Insecure.MD5": "callMD5" };

      for (const [swiftType, caller] of Object.entries(calls)) {
        const events = await eventsOf(swiftHook(swiftType, "finalize"), await appCaller(SWIFT_APIS, caller));
        const shown = events.map((event) => [event.swiftType, event.swiftKind, event.objectClass, event.returnValue!.type]);
        expect(shown).toEqual([[swiftType, "struct", undefined, `${swiftType}Digest`]]);
      }

      const { hooks } = await resolve(swiftHook("CryptoKit.HashFunction", "finalize"));
      const [own, throughProtocol] = hooks!.filter(({ implementingType }) => implementingType === "CryptoKit.SHA256");
      expect([own.codeType, throughProtocol.codeType]).toEqual(["CryptoKit.SHA256", "CryptoKit.HashFunction"]);
      expect(throughProtocol.mangledSymbol).toBe(own.mangledSymbol);
      for (const hook of [own, throughProtocol]) {
        expect(SwiftHookEvent.targetOf(hook)).toMatchObject({
          swiftType: "CryptoKit.HashFunction",
          implementingClass: "CryptoKit.SHA256",
          swiftKind: "protocol",
        });
      }
    });

    it("names the types of the parameters in the record of a hook", async () => {
      const { hooks } = await resolve(swiftHook(SERVICE, "format"));
      expect(new Set(hooks!.map((hook) => String(SwiftHookEvent.targetOf(hook).params)))).toEqual(new Set(["Swift.Int", "Swift.String"]));
    });

    it("gives a class instance with `objectId: true` its address, as the events about it have", async () => {
      const boxes: NativePointer[] = [];
      const returns = { ...DEFAULT_DECODER_SETTINGS, objectId: true, decoder: "fields" as const };

      const events = await eventsOf(swiftHook("MastgTest", "box", { returns }), (address) => {
        boxes.push(new NativeFunction(address, "pointer", [])());
      });

      const { objectId, ...identified } = events[0].returnValue!;
      expect(identified).toEqual({ type: "MASTestApp.MastgBox", value: { value: 7 } });
      expect(boxes.map(String)).toContain(String(objectId));
    });

    it("shows an instance without a text by its class and address, also with `objectId: true`", async () => {
      const returns = { ...DEFAULT_DECODER_SETTINGS, objectId: true };
      const events = await eventsOf(swiftHook("MastgTest", "box", { returns }), (address) => new NativeFunction(address, "pointer", [])());

      const { objectId, ...shown } = JSON.parse(events[0].toJsonText()).returnValue;
      expect(shown).toEqual({ type: "MASTestApp.MastgBox", value: `MASTestApp.MastgBox@${objectId}` });
    });

    it("names the class that a class method was called on, also a subclass, or the one that has the code if the call doesn't say it", async () => {
      const [baseStore, secureStore] = ["MastgBaseStore", "MastgSecureStore"].map((name) => `${TARGET_APP}.${name}`);
      const [hook] = (await resolve(swiftHook(baseStore, "save(all:)"))).hooks!;
      const call = new NativeFunction(hook.address, "int64", ["int64"]);
      const calledWith = async (x20: NativePointer) => {
        const setsClass = Interceptor.attach(hook.address, function () {
          (this.context as unknown as Record<string, NativePointer>).x20 = x20;
        });
        try {
          const [event] = await eventsOf(swiftHook(baseStore, "save(all:)"), () => call(3));
          return [event.swiftType, event.methodType, event.objectClass, event.objectId];
        } finally {
          setsClass.detach();
        }
      };
      const classNamed = (name: string) => metadataOf(Swift.type(name)!).handle;

      expect(await calledWith(classNamed(secureStore))).toEqual([baseStore, "static", secureStore, undefined]);
      expect(await calledWith(classNamed(baseStore))).toEqual([baseStore, "static", undefined, undefined]);
      // What another method can leave there.
      for (const other of [NULL, ptr(7), classNamed(SERVICE), ObjC.classes.MastgObjcTest.alloc().init().handle]) {
        expect(await calledWith(other)).toEqual([baseStore, "static", undefined, undefined]);
      }
    });

    it("names the type that has the code for a static method of a protocol that doesn't say which type it was called on", async () => {
      const [own] = (await resolve(swiftHook(CHECKSUM, "of(_:)"))).hooks!;
      // As if the struct implemented a method of a protocol.
      const hook: SwiftHook = { ...own, swiftType: `${TARGET_APP}.MastgHashing`, swiftKind: "protocol" };
      const events: SwiftHookEvent[] = [];
      const manager = new SwiftHookManager(stackTrace, { addEventToLog: (event: SwiftHookEvent) => events.push(event) } as unknown as AgentContext);
      const call = new NativeFunction(hook.address, "int64", ["uint64", "uint64"]);
      try {
        manager.registerHooks([hook]);
        await untilHooked(
          () => call(...smallString("frooky")),
          () => events.length > 0,
        );
      } finally {
        manager.unregisterHooks([hook]);
      }

      const { swiftType, swiftKind, objectClass, objectId } = events[0];
      expect([swiftType, swiftKind, objectClass, objectId]).toEqual([hook.swiftType, "protocol", CHECKSUM, undefined]);
    });

    it("records a class method as static without objectId, with an Int as a number", async () => {
      const events = await eventsOf(swiftHook("MastgSwiftService", "version"), (address) => new NativeFunction(address, "int64", [])());

      expect(events[0].methodType).toBe("static");
      expect(events[0].objectId).toBeUndefined();
      expect(events[0].returnValue).toEqual({ type: "Swift.Int", value: 2 });
    });

    it("records the methods of a private type, by their names and by their symbols", async () => {
      const fromText = await eventsOf(swiftHook(PRIVATE_ENUM, "init(stringValue:)"), (address) =>
        new NativeFunction(address, "uint8", ["uint64", "uint64"])(...smallString("demoId")),
      );
      const hash = (address: NativePointer) => new NativeFunction(address, "void", ["pointer", "uint8"])(Memory.alloc(Process.pageSize), 1);
      const byName = await eventsOf(swiftHook(PRIVATE_ENUM, "hash"), hash);
      const bySymbol = await eventsOf(swiftHook(PRIVATE_ENUM, byName[0].symbol!), hash);

      expect([fromText[0].argsIn, fromText[0].returnValue]).toEqual([
        [{ type: "Swift.String", name: "stringValue", value: "demoId" }],
        { type: `Swift.Optional<${PRIVATE_ENUM}>`, value: "demoId" },
      ]);
      for (const [event] of [byName, bySymbol]) {
        expect([event.swiftType, event.swiftKind, event.method, event.methodType]).toEqual([PRIVATE_ENUM, "enum", "hash(into:)", "instance"]);
        expect(event.argsIn!.map(({ type, name }) => [type, name])).toEqual([["Swift.Hasher", "into"]]);
      }
    });

    it("records private methods, methods of private types and methods of extensions of the app", async () => {
      const recorded = async (type: string, method: string, caller: string) => {
        const event = (await apiEvent(swiftHook(type, method), caller, () => true))!;
        return [
          event.swiftType,
          event.method,
          event.argsIn!.map(({ value }) => value),
          event.argsOut!.map(({ value }) => value),
          event.returnValue?.value,
        ];
      };

      expect(await recorded(`${TARGET_APP}.MastgSafe`, "unlock", "callPrivateMethod")).toEqual([
        `${TARGET_APP}.MastgSafe`,
        "unlock(with:attempts:)",
        ["1234", 0],
        [1],
        true,
      ]);
      expect(await recorded("MastgSecret", "repeated", "callPrivateType")).toEqual([
        `${TARGET_APP}.MastgSecret`,
        "repeated(_:)",
        [2],
        [],
        "frookyfrooky",
      ]);
      expect(await recorded("Foundation.URL", "$s10Foundation3URLV10MASTestAppE11mastgSigned4withS2S_tF", "callExtension")).toEqual([
        "Foundation.URL",
        "mastgSigned(with:)",
        ["abc"],
        [],
        "https://mas.owasp.org/MASTG/?sig=abc",
      ]);
    });

    it("records a method of an extension in another module, hooked by its mangled symbol", async () => {
      const declaration = swiftHook("Swift.String", "$sSS10FoundationE36_unconditionallyBridgeFromObjectiveCySSSo8NSStringCSgFZ");
      const isTemporaryDirectory = (event: SwiftHookEvent) => String(firstArg(event)).endsWith("/tmp/");

      const event = (await apiEvent(declaration, "callDataWrite", isTemporaryDirectory))!;

      expect([event.swiftType, event.method, event.methodType]).toEqual(["Swift.String", "_unconditionallyBridgeFromObjectiveC(_:)", "static"]);
      expect(event.returnValue).toEqual({ type: "Swift.String", value: firstArg(event) });
    });

    // The linker of a release build folds functions of the same machine code into one.
    it("reads the arguments of a method as it takes them, also if the bridge finds another function at its address", async () => {
      const [[byAddress], [byValue]] = (await resultsOf(
        await new SwiftHookManager(stackTrace, {} as AgentContext).resolveHooks([swiftHook(CATALOG, "passInout"), swiftHook(CATALOG, "passInt")]),
      )) as SwiftHook[][];
      const events: SwiftHookEvent[] = [];
      const agent = { addEventToLog: (event: SwiftHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new SwiftHookManager(stackTrace, agent);
      const hook = { ...byAddress, address: byValue.address };
      const number = Memory.alloc(8).writeS64(42);
      expect(manager.registerHooks([hook])).toBe(1);
      try {
        await untilHooked(
          () => new NativeFunction(hook.address, "int64", ["pointer"])(number),
          () => events.length > 0,
        );
      } finally {
        manager.unregisterHooks([hook]);
      }

      expect(events[0].argsIn).toEqual([{ type: "Swift.Int", value: 42 }]);
    });

    it("records a call once for each hooked method at its address, and skips one that takes other values", async () => {
      const declarations = ["callDate", "callURL", "passMixed"].map((method) => swiftHook(SWIFT_APIS, method));
      const events: SwiftHookEvent[] = [];
      const agent = { addEventToLog: (event: SwiftHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new SwiftHookManager(stackTrace, agent);
      const [[callDate], [callURL], [passMixed]] = (await resultsOf(await manager.resolveHooks(declarations))) as SwiftHook[][];
      const { address } = callDate;
      const hooks = [callDate, { ...callURL, address }, { ...passMixed, address }];
      const warnSpy = spyOn(logger, "warn");
      try {
        expect(manager.registerHooks(hooks)).toBe(2);
        await untilHooked(
          () => new NativeFunction(address, "int64", [])(),
          () => events.length > 1,
        );
        expect(events.slice(0, 2).map(({ method, argsIn, returnValue }) => [method, argsIn, returnValue?.value])).toEqual([
          ["callDate()", [], 60],
          ["callURL()", [], 60],
        ]);
        const [sameValues, otherValues] = warnSpy.mock.calls.map(([message]) => String(message));
        expect(sameValues).toContain(`${SWIFT_APIS}.callURL() is the same function as ${SWIFT_APIS}.callDate() (${address})`);
        expect(otherValues).toContain(`it is the same function as ${SWIFT_APIS}.callDate() -> Swift.Int, which takes or returns other values`);
      } finally {
        warnSpy.mockRestore();
        manager.unregisterHooks(hooks);
      }
    });

    it("lists the other hooks on the same method, and records nothing once they are unregistered", async () => {
      const events: SwiftHookEvent[] = [];
      const agent = { addEventToLog: (event: SwiftHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new SwiftHookManager(stackTrace, agent);
      const [[first], [second]] = (await resultsOf(
        await manager.resolveHooks([swiftHook("MastgTest", "passInt16"), swiftHook(STRUCT, "passInt16(_:)")]),
      )) as SwiftHook[][];
      const passInt16 = new NativeFunction(first.address, "int16", ["int16"]);

      expect(manager.registerHooks([first, second])).toBe(2);
      try {
        expect(manager.otherHooksOnSameFunction(first)).toEqual([second]);
        expect(manager.describeInstalledHook(second)).toBe(`${STRUCT}.passInt16(_:)`);
        await untilHooked(
          () => passInt16(7),
          () => events.length >= 2,
        );
      } finally {
        manager.unregisterHooks([first, second]);
      }
      events.length = 0;
      expect(passInt16(7)).toBe(7);

      expect(events).toHaveLength(0);
      expect(manager.otherHooksOnSameFunction(first)).toEqual([]);
      expect(manager.describeInstalledHook(first)).toBeUndefined();
    });

    it(
      "records a call once per hook when three hooks attach to the method",
      async () => {
        const recorded = await recordCalls(
          [swiftHook("MastgTest", "passBool"), swiftHook("MastgTest", "passBool(_:)"), swiftHook(STRUCT, "passBool")],
          "passBool",
          (address) => new NativeFunction(address, "bool", ["bool"])(1),
        );

        expect(recorded).toEqual({ hooks: 3, events: Array(3).fill("true -> true"), logged: [] });
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "records a call that matches the argFilter of a declared param",
      async () => {
        const params = normalizeInputSwiftParams([{ type: "Int8", name: "value", settings: { argFilter: { min: 101 } } }], DEFAULT_DECODER_SETTINGS);

        const recorded = await recordCalls([swiftHook("MastgTest", "passInt8(_:)", { params })], "passInt8", (address) =>
          new NativeFunction(address, "int8", ["int8"])(127),
        );

        expect(recorded).toEqual({ hooks: 1, events: ["value=127 -> 127"], logged: [] });
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "builds no stack trace for a call that the argFilter drops",
      async () => {
        const build = fn(() => ({ java: [], native: [] }));
        const manager = new SwiftHookManager({ build } as unknown as PlatformStackTrace, {} as AgentContext);
        const params = normalizeInputSwiftParams([{ type: "Int8", name: "value", settings: { argFilter: { equals: 1 } } }], DEFAULT_DECODER_SETTINGS);
        const hookSettings = { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true };
        const declaration = swiftHook("MastgTest", "passInt8(_:)", { params, hookSettings });
        const [hook] = (await resultsOf(await manager.resolveHooks([declaration]))).flat() as SwiftHook[];
        expect(manager.registerHooks([hook])).toBe(1);
        try {
          await untilHooked(
            () => new NativeFunction(hook.address, "int8", ["int8"])(127),
            () => filteredCallCount(hook) > 0,
          );
          expect(build).not.toHaveBeenCalled();
        } finally {
          manager.unregisterHooks([hook]);
        }
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "records a call once per hook: by name, by a pattern with native stack traces, and with an argFilter",
      async () => {
        const params = normalizeInputSwiftParams([{ type: "Int64", name: "value", settings: { argFilter: { min: 101 } } }], DEFAULT_DECODER_SETTINGS);
        const withStackTrace = { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true, maxStackFrames: 4 };

        const recorded = await recordCalls(
          [
            swiftHook("MastgTest", "passInt64"),
            swiftHook("MastgTest", "passInt*", { hookSettings: withStackTrace }),
            swiftHook("MastgTest", "passInt64(_:)", { params }),
          ],
          "passInt64",
          (address) => new NativeFunction(address, "int64", ["int64"])(int64("9223372036854775807")),
        );

        const value = '"9223372036854775807"';
        expect(recorded).toEqual({
          hooks: 3,
          events: [`${value} -> ${value}`, `${value} -> ${value} with a native stack trace`, `value=${value} -> ${value}`].sort(),
          logged: [],
        });
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it("starts the stack trace with the direct caller, and ends it at maxStackFrames", async () => {
      const hookSettings = { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true, maxStackFrames: 2 };

      const [event] = await eventsOfCallers(swiftHook("MastgSafe", "unlock", { hookSettings }), ["callPrivateMethod"], SWIFT_APIS);

      const frames = event.stackTrace!.native;
      expect(frames).toHaveLength(2);
      expect(frames[0]).toContain("check");
      expect(frames[1]).toContain("callPrivateMethod");
    });

    it("has a stack trace for an async method too", async () => {
      const hookSettings = { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true };

      const [event] = await eventsOfCallers(swiftHook(CATALOG, "passAsync", { hookSettings }), ["callAsync"]);

      // The Swift runtime starts it on another thread.
      expect(event.stackTrace!.native[0]).toContain("libswift_Concurrency.dylib");
    });
  });
  describe("argument and return filters", () => {
    const returning = (returnFilter: ArgFilter) => ({ returns: { ...DEFAULT_DECODER_SETTINGS, returnFilter } });

    async function countsOf(declaration: SwiftHookDeclaration, call: (address: NativePointer) => void) {
      const events: SwiftHookEvent[] = [];
      const agent = { addEventToLog: (event: SwiftHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new SwiftHookManager(stackTrace, agent);
      const [hook] = (await resultsOf(await manager.resolveHooks([declaration]))).flat() as SwiftHook[];
      expect(manager.registerHooks([hook])).toBe(1);
      try {
        await untilHooked(
          () => call(hook.address),
          () => events.length + filteredCallCount(hook) > 0,
        );
      } finally {
        manager.unregisterHooks([hook]);
      }
      return { recorded: valuesOf(events), filtered: filteredCallCount(hook) };
    }

    it("records only the calls whose return value matches", async () => {
      const declaration = swiftHook("MastgTest", "passInt16(_:)", returning({ equals: 7 }));

      const { recorded, filtered } = await countsOf(declaration, (address) => {
        const passInt16 = new NativeFunction(address, "int16", ["int16"]);
        passInt16(6);
        passInt16(7);
      });

      expect(recorded).toEqual([[[7], 7]]);
      expect(filtered).toBe(1);
    });

    it("compares the number of a return value that is shown as the name of a constant", async () => {
      const returns = { ...DEFAULT_DECODER_SETTINGS, decoder: { constant: { OK: 7 } }, returnFilter: { equals: 7 } };

      const { recorded } = await countsOf(swiftHook("MastgTest", "passInt16(_:)", { returns }), (address) =>
        new NativeFunction(address, "int16", ["int16"])(7),
      );

      expect(recorded).toEqual([[[7], "OK"]]);
    });

    it("drops a call by the argFilter of a parameter whose type only the call knows", async () => {
      const argFilter: ArgFilter = { not: { equals: "frooky" } };
      const params = normalizeInputSwiftParams([["Data", "data", { argFilter }]], DEFAULT_DECODER_SETTINGS);

      const { recorded, filtered } = await countsOf(swiftHook(CATALOG, "passDataProtocol", { params }), await appCaller(CATALOG, "callDataProtocol"));

      expect([recorded, filtered]).toEqual([[], 1]);
    });

    it("drops a call that throws", async () => {
      const call = await appCaller(CATALOG, "callThrowingThrows");

      const { recorded, filtered } = await countsOf(swiftHook(CATALOG, "passThrowing", returning({ not: { equals: "x" } })), call);

      expect([recorded, filtered]).toEqual([[], 1]);
    });

    it("skips a hook on a method that returns nothing", async () => {
      const manager = new SwiftHookManager(stackTrace, {} as AgentContext);
      const declaration = swiftHook(CATALOG, "passInoutIncrement", returning({ equals: 1 }));
      const [hooks] = (await resultsOf(await manager.resolveHooks([declaration]))) as SwiftHook[][];
      const warnSpy = spyOn(logger, "warn");
      try {
        expect(manager.registerHooks(hooks)).toBe(0);
        expect(warnSpy.mock.calls.map(([message]) => String(message))).toEqual([
          `Failed to hook ${CATALOG}.passInoutIncrement(_:) (${CATALOG}.passInoutIncrement(inout Swift.Int) -> ()): Error: it has a 'returnFilter', but returns no value`,
        ]);
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe("caller filters", () => {
    async function filteredEventsOfCaller(type: string, method: string, callerName: string): Promise<{ events: SwiftHookEvent[]; debug: string[] }> {
      const [caller] = (await resolve(swiftHook(type, callerName))).hooks!;
      const hookSettings = { ...DEFAULT_HOOK_SETTINGS, callerFilter: { equals: Process.getModuleByAddress(caller.address).name } };
      const debugSpy = spyOn(logger, "debug");
      try {
        const events = await eventsOfCallers(swiftHook(type, method, { hookSettings }), [callerName], type);
        return { events, debug: debugSpy.mock.calls.map(([message]) => String(message)) };
      } finally {
        debugSpy.mockRestore();
      }
    }

    it("checks the callerFilter on a struct in a d and an x register of a call from its module", async () => {
      const { events, debug } = await filteredEventsOfCaller(SWIFT_APIS, "passMixed", "callPassMixed");

      expect(debug).toContain(`Caller filter on ${SWIFT_APIS}.passMixed(_:): checked in JS, via Swift.Interceptor`);
      expect(valuesOf(events)).toEqual([[[{ ratio: 0.5, count: 8 }], { ratio: 0.5, count: 8 }]]);
    });

    it("checks the callerFilter on a struct passed by address and returned at the address x8 held", async () => {
      const value = Object.fromEntries(["a", "b", "c", "d", "e"].map((field, i) => [field, CATALOG_INTS[i]]));

      const { events, debug } = await filteredEventsOfCaller(CATALOG, "passFiveInts", "callFiveInts");

      expect(debug).toContain(`Caller filter on ${CATALOG}.passFiveInts(_:): checked in JS, via Swift.Interceptor`);
      expect(valuesOf(events)).toEqual([[[value], value]]);
    });

    async function calledFromItsModule(): Promise<{ equals: string }> {
      const [caller] = (await resolve(swiftHook(CATALOG, "callFiveInts"))).hooks!;
      return { equals: Process.getModuleByAddress(caller.address).name };
    }

    // `startsTask`: the call returns before the function has run, as callAsync does.
    async function recordWithFilters(
      declaration: SwiftHookDeclaration,
      callerFilters: (CallerFilter | null)[],
      call: () => void,
      startsTask = false,
    ) {
      const recordedHooks: SwiftHook[] = [];
      const agent = { addEventToLog: (_event: SwiftHookEvent, hook: SwiftHook) => recordedHooks.push(hook) } as unknown as AgentContext;
      const manager = new SwiftHookManager(stackTrace, agent);
      const declarations = callerFilters.map((callerFilter) => ({ ...declaration, hookSettings: { ...DEFAULT_HOOK_SETTINGS, callerFilter } }));
      const hooks = (await resultsOf(await manager.resolveHooks(declarations))).map((resolved) => resolved![0]);
      const counts = () => hooks.map((hook) => [recordedHooks.filter((recorded) => recorded === hook).length, filteredCallCount(hook)]);
      expect(manager.registerHooks(hooks)).toBe(hooks.length);
      try {
        await untilHooked(call, () => counts().some(([recorded, filtered]) => recorded + filtered > 0));
        // The tasks of earlier calls may still start their function, and no condition tells when the last one has.
        if (startsTask) await sleepMilliseconds(100);
        const before = counts();
        call();
        const counted = () => counts().map(([recorded, filtered], i) => ({ recorded: recorded - before[i][0], filtered: filtered - before[i][1] }));
        await waitUntil(() => counted().every(({ recorded, filtered }) => recorded + filtered > 0));
        return counted();
      } finally {
        manager.unregisterHooks(hooks);
      }
    }

    it("counts a call that all hooks drop, and one that only some of them drop, for each hook", async () => {
      const call = await appCaller(CATALOG, "callFiveInts");
      const appModule = await calledFromItsModule();
      const declaration = swiftHook(CATALOG, "passFiveInts");

      expect(await recordWithFilters(declaration, [{ not: appModule }], call)).toEqual([{ recorded: 0, filtered: 1 }]);
      expect(await recordWithFilters(declaration, [{ not: appModule }, { equals: "never" }], call)).toEqual([
        { recorded: 0, filtered: 1 },
        { recorded: 0, filtered: 1 },
      ]);
      expect(await recordWithFilters(declaration, [{ not: appModule }, appModule, null], call)).toEqual([
        { recorded: 0, filtered: 1 },
        { recorded: 1, filtered: 0 },
        { recorded: 1, filtered: 0 },
      ]);
    });

    it("checks the module of the caller, not the one that has the method", async () => {
      const call = await appCaller(SWIFT_APIS, "callTokenVault");
      const appModule = await calledFromItsModule();

      expect(await recordWithFilters(swiftHook("MastgSDK.MastgTokenVault", "store"), [appModule, { not: appModule }], call)).toEqual([
        { recorded: 1, filtered: 0 },
        { recorded: 0, filtered: 1 },
      ]);
    });

    it("drops a call of a throwing and of an async function", async () => {
      const appModule = await calledFromItsModule();
      for (const [method, caller] of [
        ["passAsync", "callAsync"],
        ["passThrowing", "callThrowingThrows"],
      ]) {
        const call = await appCaller(CATALOG, caller);
        const counted = await recordWithFilters(swiftHook(CATALOG, method), [{ not: appModule }], call, caller === "callAsync");
        expect(counted).toEqual([{ recorded: 0, filtered: 1 }]);
      }
    });

    it("counts an init that __allocating_init delegates to as one call", async () => {
      const [boxFn] = (await resolve(swiftHook("MastgTest", "box"))).hooks!;
      const makeBox = new NativeFunction(boxFn.address, "pointer", []);
      const declaration = swiftHook("MastgBox", "init(value:)");

      expect(await recordWithFilters(declaration, [await calledFromItsModule()], () => makeBox())).toEqual([{ recorded: 1, filtered: 0 }]);
    });
  });

  describe("the values of an event", () => {
    it("decodes the argument and return value of a struct's static method, without objectId", async () => {
      const events = await eventsOf(swiftHook("MastgTest", "passInt32"), (address) => new NativeFunction(address, "int", ["int"])(2147483647));

      const event = events[0];
      expect([event.swiftType, event.swiftKind, event.method, event.methodType]).toEqual([STRUCT, "struct", "passInt32(_:)", "static"]);
      expect(String(event.symbol)).toMatch(/^\$s10MASTestApp9MastgTestV9passInt32/);
      expect(event.argsIn!.map((arg) => [arg.type, arg.value])).toEqual([["Swift.Int32", 2147483647]]);
      expect(event.returnValue!.value).toBe(2147483647);
      expect(event.objectId).toBeUndefined();
    });

    it("decodes a Swift.String and a Swift.Character argument and return value", async () => {
      const strings = await eventsOf(swiftHook("MastgTest", "passString"), (address) =>
        new NativeFunction(address, ["uint64", "uint64"], ["uint64", "uint64"])(...smallString("Welcome OWASP")),
      );
      const chars = await eventsOfCallers(swiftHook(CATALOG, "passCharacter"), ["callCharacter"]);

      expect(strings[0].argsIn!.map((arg) => [arg.type, arg.value])).toEqual([["Swift.String", "Welcome OWASP"]]);
      expect(strings[0].returnValue!.value).toBe("Welcome OWASP");
      expect(chars[0].argsIn).toEqual([{ type: "Swift.Character", value: "A" }]);
      expect(chars[0].returnValue).toEqual({ type: "Swift.Character", value: "A" });
    });

    it("decodes the argument and return value of a static method of a nested type", async () => {
      const events = await eventsOf(swiftHook("Legacy.Checksum", "of"), (address) =>
        new NativeFunction(address, "int64", ["uint64", "uint64"])(...smallString("frooky")),
      );

      const event = events[0];
      expect([event.swiftType, event.swiftKind, event.method, event.methodType]).toEqual([CHECKSUM, "struct", "of(_:)", "static"]);
      expect(event.argsIn!.map((arg) => [arg.type, arg.value])).toEqual([["Swift.String", "frooky"]]);
      expect(event.returnValue).toEqual({ type: "Swift.Int", value: 3028871706 });
    });

    it("decodes a Double and a Float, from the floating-point registers", async () => {
      const double = await eventsOf(swiftHook("MastgTest", "passDouble"), (address) => new NativeFunction(address, "double", ["double"])(3.25));
      const float = await eventsOf(swiftHook("MastgTest", "passFloat"), (address) => new NativeFunction(address, "float", ["float"])(2.5));

      expect([double[0].argsIn, double[0].returnValue]).toEqual([[{ type: "Swift.Double", value: 3.25 }], { type: "Swift.Double", value: 3.25 }]);
      expect([float[0].argsIn, float[0].returnValue]).toEqual([[{ type: "Swift.Float", value: 2.5 }], { type: "Swift.Float", value: 2.5 }]);
    });

    it(
      "decodes the Double of Foundation.Date.init(timeIntervalSinceNow:) and the Date it returns at x8",
      async () => {
        const call = await apiEvent(swiftHook("Foundation.Date", "init(timeIntervalSinceNow:)"), "callDate", (e) => e.argsIn?.[0]?.value === 60);

        expect(call?.argsIn).toEqual([{ type: "Swift.Double", name: "timeIntervalSinceNow", value: 60 }]);
        expect(call?.returnValue?.type).toBe("Foundation.Date");
        const secondsAhead = (Date.parse(String(call?.returnValue?.value)) - Date.now()) / 1000;
        expect(secondsAhead > 30 && secondsAhead <= 60).toBe(true);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it("decodes an Optional of a class instance as its reference, nil as null", async () => {
      const events = await eventsOf(swiftHook("MastgAbiCatalog", "passOptionalBox"), (address) =>
        new NativeFunction(address, "pointer", ["pointer"])(NULL),
      );

      expect([events[0].argsIn, events[0].returnValue]).toEqual([
        [{ type: "Swift.Optional<MASTestApp.MastgBox>", value: null }],
        { type: "Swift.Optional<MASTestApp.MastgBox>", value: null },
      ]);
    });

    it("decodes a struct split into a d and an x register as an object of its fields", async () => {
      const events = await eventsOfCallers(swiftHook(SWIFT_APIS, "passMixed"), ["callPassMixed"], SWIFT_APIS);

      expect(valuesOf(events)).toEqual([[[{ ratio: 0.5, count: 8 }], { ratio: 0.5, count: 8 }]]);
      expect(events[0].argsIn![0].type).toBe(`${TARGET_APP}.MastgMixed`);
    });

    it("decodes a struct of two Int32, merged into one x register", async () => {
      const events = await eventsOfCallers(swiftHook(CATALOG, "passPair32"), ["callPair32"]);

      expect(valuesOf(events)).toEqual([[[{ a: -3, b: 7 }], { a: -3, b: 7 }]]);
    });

    it("decodes a struct of a Bool and an Int8, merged into one x register, and a Float in an s register", async () => {
      const events = await eventsOfCallers(swiftHook(CATALOG, "passFlags"), ["callFlags"]);

      expect(valuesOf(events)).toEqual([[[{ on: true, level: -2, ratio: 2.5 }], { on: true, level: -2, ratio: 2.5 }]]);
    });

    it("decodes a struct in a struct", async () => {
      const value = { mixed: { ratio: 1.5, count: CATALOG_INT_1 }, name: "frooky" };

      const events = await eventsOfCallers(swiftHook(CATALOG, "passLabeled"), ["callLabeled"]);

      expect(valuesOf(events)).toEqual([[[value], value]]);
    });

    it("decodes a struct of more than 4 parts, passed by address and returned at the address x8 held", async () => {
      const value = Object.fromEntries(["a", "b", "c", "d", "e"].map((field, i) => [field, CATALOG_INTS[i]]));

      const events = await eventsOfCallers(swiftHook(CATALOG, "passFiveInts"), ["callFiveInts"]);

      expect(valuesOf(events)).toEqual([[[value], value]]);
    });

    it("decodes a tuple as an array", async () => {
      const events = await eventsOfCallers(swiftHook(CATALOG, "passTuple"), ["callTuple"]);

      expect(valuesOf(events)).toEqual([[[[CATALOG_INT_1, 1.5]], [CATALOG_INT_1, 1.5]]]);
    });

    it("decodes Optionals of numbers with a tag after the value, as their value or null", async () => {
      const int = await eventsOfCallers(swiftHook(CATALOG, "passOptionalInt"), ["callOptionalInt", "callOptionalIntNone"]);
      const int32 = await eventsOfCallers(swiftHook(CATALOG, "passOptionalInt32"), ["callOptionalInt32", "callOptionalInt32None"]);
      const double = await eventsOfCallers(swiftHook(CATALOG, "passOptionalDouble"), ["callOptionalDouble", "callOptionalDoubleNone"]);

      expect([valuesOf(int), valuesOf(int32), valuesOf(double)]).toEqual([
        [
          [[CATALOG_INT_1], CATALOG_INT_1],
          [[null], null],
        ],
        [
          [[-3], -3],
          [[null], null],
        ],
        [
          [[1.5], 1.5],
          [[null], null],
        ],
      ]);
    });

    it("decodes Optionals whose nil is a bit pattern the value doesn't use: of a String, Data, an enum", async () => {
      const string = await eventsOfCallers(swiftHook(CATALOG, "passOptionalString"), ["callOptionalString", "callOptionalStringNone"]);
      const data = await eventsOfCallers(swiftHook(CATALOG, "passOptionalData"), ["callOptionalData", "callOptionalDataNone"]);
      const color = await eventsOfCallers(swiftHook(CATALOG, "passOptionalColor"), ["callOptionalColor", "callOptionalColorNone"]);

      expect([valuesOf(string), valuesOf(data), valuesOf(color)]).toEqual([
        [
          [["frooky"], "frooky"],
          [[null], null],
        ],
        [
          [["frooky"], "frooky"],
          [[null], null],
        ],
        [
          [["blue"], "blue"],
          [[null], null],
        ],
      ]);
    });

    it("decodes an Optional of a struct, with a tag after the struct", async () => {
      const value = { ratio: 1.5, count: CATALOG_INT_1 };

      const events = await eventsOfCallers(swiftHook(CATALOG, "passOptionalMixed"), ["callOptionalMixed", "callOptionalMixedNone"]);

      expect(valuesOf(events)).toEqual([
        [[value], value],
        [[null], null],
      ]);
    });

    it("decodes an enum as the name of its case, with its payload", async () => {
      const color = await eventsOfCallers(swiftHook(CATALOG, "passColor"), ["callColor"]);
      const payload = await eventsOfCallers(swiftHook(CATALOG, "passPayload"), ["callPayloadRatio", "callPayloadPair"]);

      expect([valuesOf(color), valuesOf(payload)]).toEqual([
        [[["blue"], "blue"]],
        [
          [[{ ratio: 1.5 }], { ratio: 1.5 }],
          [[{ pair: CATALOG_INTS.slice(0, 2) }], { pair: CATALOG_INTS.slice(0, 2) }],
        ],
      ]);
    });

    it("decodes a text with a NUL character", async () => {
      // `a`, NUL and `b`, which a String keeps in its two words.
      const [first, second] = [0x620061, uint64("0xe300000000000000")];

      const events = await eventsOf(swiftHook(CATALOG, "passString"), (address) =>
        new NativeFunction(address, ["uint64", "uint64"], ["uint64", "uint64"])(first, second),
      );

      expect(valuesOf(events.slice(0, 1))).toEqual([[["a\0b"], "a\0b"]]);
    });

    it("decodes an Array, a Set, and a Dictionary", async () => {
      const strings = await eventsOfCallers(swiftHook(CATALOG, "passStringArray"), ["callStringArray"]);
      const ints = await eventsOfCallers(swiftHook(CATALOG, "passArray"), ["callArray"]);
      const setEvents = await eventsOfCallers(swiftHook(CATALOG, "passSet"), ["callSet"]);
      const dictEvents = await eventsOfCallers(swiftHook(CATALOG, "passDictionary"), ["callDictionary"]);

      expect([valuesOf(strings), valuesOf(ints)]).toEqual([
        [[[["a", "frooky"]], ["a", "frooky"]]],
        [[[CATALOG_INTS.slice(0, 2)], CATALOG_INTS.slice(0, 2)]],
      ]);
      expect((setEvents[0].argsIn![0].value as string[]).slice().sort()).toEqual(CATALOG_INTS.slice(0, 2));
      expect(dictEvents[0].argsIn![0].value).toEqual({ [CATALOG_INTS[0]]: CATALOG_INTS[1] });
    });

    it(
      "says that a Set or a Dictionary with more than maxItems entries is cut",
      async () => {
        const decoderSettings = { ...DEFAULT_BASE_DECODER_SETTINGS, maxItems: 1 };
        const [set] = await eventsOfCallers(swiftHook(CATALOG, "passSet", { decoderSettings }), ["callSet"]);
        const dictionary = await apiEvent(
          swiftHook("Foundation.JSONEncoder", "encode(_:)", { decoderSettings }),
          "callJSONEncoder",
          (e) => e.returnValue?.value === '{"token":"frooky-token","user":"admin"}',
        );

        // Swift orders the entries in another way in each process.
        expect((firstArg(set) as unknown[]).slice(1)).toEqual(["[truncated at 1]"]);
        expect(Object.entries(firstArg(dictionary!) as object).slice(1)).toEqual([["...", "[truncated at 1]"]]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it("decodes what a hook doesn't declare with the settings of the hook", async () => {
      const decoderSettings = { ...DEFAULT_BASE_DECODER_SETTINGS, maxLength: 3, byteFormat: "hex" as const };

      const events = await eventsOfCallers(swiftHook(CATALOG, "passData", { decoderSettings }), ["callData"]);

      expect(valuesOf(events)).toEqual([[["0x66726f..."], "0x66726f..."]]);
    });

    it(
      "decodes integers of each width and sign, a Bool, a Double, a Float and a String",
      async () => {
        const values: [method: string, caller: string, value: unknown][] = [
          ["passInt", "callInt", CATALOG_INT_1],
          ["passInt8", "callInt8", -2],
          ["passInt16", "callInt16", -4],
          ["passInt32", "callInt32", -3],
          ["passInt64", "callInt64", CATALOG_INT_1],
          ["passUInt", "callUInt", "9946773765235542529"],
          ["passUInt8", "callUInt8", 250],
          ["passBool", "callBool", true],
          ["passDouble", "callDouble", 1.5],
          ["passFloat", "callFloat", 2.5],
          ["passString", "callString", "frooky"],
        ];

        const decoded: unknown[] = [];
        for (const [method, caller] of values) decoded.push(valuesOf(await eventsOfCallers(swiftHook(CATALOG, method), [caller])));

        expect(decoded).toEqual(values.map(([, , value]) => [[[value], value]]));
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes plain values of a function as through the bridge, and leaves the other functions to the bridge",
      async () => {
        if (Process.arch !== "arm64") return;
        const callersOf: Record<string, string[]> = {
          Payload: ["callPayloadRatio", "callPayloadPair"],
          Date: ["callPassDate"],
          URL: ["callPassURL"],
        };
        const plain = [
          ...["Int", "Int8", "Int16", "Int32", "Int64", "UInt", "UInt8", "Bool", "Double", "Float", "String"],
          ...["IntDoubleInt", "DoubleIntInt", "BoolStringDouble", "Data", "Array", "StringArray"],
          ...["OptionalInt", "OptionalInt32", "OptionalDouble", "OptionalString", "OptionalData", "OptionalBox"],
          ...["Character", "Color", "Tuple", "FourInts", "FiveInts", "Set", "Dictionary", "Box"],
          ...["Pair32", "Flags", "Labeled", "OptionalMixed", "OptionalColor", "Payload", "Date", "URL"],
        ];
        for (const name of plain) {
          const { address, signature } = (await resolve(swiftHook(CATALOG, `pass${name}`))).hooks![0];
          const callers = callersOf[name] ?? (name.startsWith("Optional") ? [`call${name}`, `call${name}None`] : [`call${name}`]);
          for (const caller of callers) {
            const [call, ours, bridged] = [await appCaller(CATALOG, caller), [] as unknown[], [] as unknown[]];
            const decoded = (value: unknown, type: string) =>
              new SwiftDecoderResolver({ type, settings: DEFAULT_DECODER_SETTINGS }).resolveDecoder().decode(value).value;
            const callbacksFor = (values: unknown[]) => ({
              onEnter: (args: unknown[]) => void values.push(args.map((arg, i) => decoded(arg, signature.argTypeNames[i]))),
              onLeave: (returnValue: unknown) => void values.push(decoded(returnValue, signature.retTypeName)),
            });
            const listeners = [
              attachToPlainFunction(address, signature, callbacksFor(ours)),
              Swift.Interceptor.attach(address, callbacksFor(bridged)),
            ];
            try {
              await untilHooked(call, () => ours.length > 0 && bridged.length > 0);
            } finally {
              for (const listener of listeners) listener?.detach();
            }
            expect([caller, ...ours.slice(-2)]).toEqual([caller, ...bridged.slice(-2)]);
          }
        }

        for (const name of ["Inout", "Async", "NineInts", "NineDoubles", "Generic"]) {
          const { address, signature } = (await resolve(swiftHook(CATALOG, `pass${name}`))).hooks![0];
          expect([name, attachToPlainFunction(address, signature, {})]).toEqual([name, undefined]);
        }
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it("decodes a struct of four Ints, in four x registers", async () => {
      const value = Object.fromEntries(["a", "b", "c", "d"].map((field, i) => [field, CATALOG_INTS[i]]));

      const events = await eventsOfCallers(swiftHook(CATALOG, "passFourInts"), ["callFourInts"]);

      expect(valuesOf(events)).toEqual([[[value], value]]);
    });

    it("decodes Ints, Doubles, a Bool and a String in each order, from the x and d registers they take", async () => {
      const intDoubleInt = await eventsOfCallers(swiftHook(CATALOG, "passIntDoubleInt"), ["callIntDoubleInt"]);
      const doubleIntInt = await eventsOfCallers(swiftHook(CATALOG, "passDoubleIntInt"), ["callDoubleIntInt"]);
      const boolStringDouble = await eventsOfCallers(swiftHook(CATALOG, "passBoolStringDouble"), ["callBoolStringDouble"]);

      expect([valuesOf(intDoubleInt), valuesOf(doubleIntInt), valuesOf(boolStringDouble)]).toEqual([
        [[[CATALOG_INT_1, 1.5, CATALOG_INTS[1]], CATALOG_INTS[1]]],
        [[[1.5, CATALOG_INT_1, CATALOG_INTS[1]], CATALOG_INTS[1]]],
        [[[true, "frooky", 1.5], 1.5]],
      ]);
    });

    it("decodes a class instance by its class and address, and by its fields with `types`", async () => {
      const events = await eventsOfCallers(swiftHook(CATALOG, "passBox"), ["callBox"]);

      expect(events[0].argsIn![0].type).toBe(`${TARGET_APP}.MastgBox`);
      expect(events[0].argsIn![0].value).toMatch(/^MASTestApp\.MastgBox@0x[0-9a-f]+$/);
      expect(events[0].returnValue?.value).toBe(events[0].argsIn![0].value);
      const { settings: settingsByType } = readTypes({ MastgBox: { decoder: "fields" } });
      const withFields = await eventsOfCallers(swiftHook(CATALOG, "passBox", { settingsByType }), ["callBox"]);
      expect(withFields[0].argsIn![0].value).toEqual({ value: CATALOG_INT_1 });
    });

    it("decodes a closure as the address of its function, and the value it returns", async () => {
      const events = await eventsOfCallers(swiftHook(CATALOG, "passClosure"), ["callClosure"]);

      expect(String(events[0].argsIn![0].value)).toMatch(/^0x[0-9a-f]+$/);
      expect(events[0].returnValue?.value).toBe(42);
    });

    it("decodes an inout argument the function doesn't change, on entry and on leave", async () => {
      const events = await eventsOfCallers(swiftHook(CATALOG, "passInout"), ["callInout"]);

      expect([events[0].argsIn, events[0].argsOut, events[0].returnValue?.value]).toEqual([
        [{ type: "Swift.Int", value: CATALOG_INT_1 }],
        [{ type: "Swift.Int", value: CATALOG_INT_1 }],
        CATALOG_INT_1,
      ]);
    });

    it(
      "decodes the Arrays of MastgTest element by element, each by the size of its element type",
      async () => {
        const values: [method: string, caller: string, value: unknown][] = [
          ["passBoolArray", "callBoolArray", [true, false]],
          ["passInt8Array", "callInt8Array", [-2, 127]],
          ["passInt16Array", "callInt16Array", [-4, 32767]],
          ["passInt32Array", "callInt32Array", [-3, 2147483647]],
          ["passInt64Array", "callInt64Array", [-1, "9223372036854775807"]],
          ["passFloatArray", "callFloatArray", [2.5, -0.5]],
          ["passDoubleArray", "callDoubleArray", [1.5, -2.25]],
          ["passCharArray", "callCharArray", ["x", "é"]],
          ["passList", "callList", ["a", "b", "c"]],
        ];

        const decoded: unknown[] = [];
        for (const [method, caller] of values) {
          decoded.push(valuesOf(await eventsOfCallers(swiftHook(STRUCT, method), [caller], STRUCT)));
        }

        expect(decoded).toEqual(values.map(([, , value]) => [[[value], value]]));
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the Character, Dictionary, Set, enum, labeled tuple and Objective-C object of MastgTest",
      async () => {
        const char = await eventsOfCallers(swiftHook(STRUCT, "passChar"), ["callChar"], STRUCT);
        const map = await eventsOfCallers(swiftHook(STRUCT, "passMap"), ["callMap"], STRUCT);
        const set = await eventsOfCallers(swiftHook(STRUCT, "passSet"), ["callSet"], STRUCT);
        const direction = await eventsOfCallers(swiftHook(STRUCT, "passEnum"), ["callEnum"], STRUCT);
        const user = await eventsOfCallers(swiftHook(STRUCT, "echoUser"), ["callEchoUser"], STRUCT);
        const decimal = await eventsOfCallers(swiftHook(STRUCT, "passDecimalNumber"), ["callDecimalNumber"], STRUCT);

        expect([valuesOf(char), valuesOf(map), valuesOf(set), valuesOf(direction), valuesOf(user)]).toEqual([
          [[["é"], "é"]],
          [[[{ key: "value" }], { key: "value" }]],
          [[[["a"]], ["a"]]],
          [[["north"], "north"]],
          [[[{ name: "admin", isAdmin: true }], { name: "admin", isAdmin: true }]],
        ]);
        expect(direction[0].argsIn![0].type).toBe(`${STRUCT}.Direction`);
        expect([decimal[0].argsIn, decimal[0].returnValue]).toEqual([
          [{ type: "__C.NSDecimalNumber", value: "3.141592653589793238462643383" }],
          { type: "__C.NSDecimalNumber", value: "3.141592653589793238462643383" },
        ]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it("names and decodes a value of a private type in generic code as anywhere else", async () => {
      const [{ qualifiedName, descriptor }] = findSwiftTypes("MastgSecret").values();
      const type = getMetadata(new ContextDescriptor(descriptor));
      const secret = instanceFromJSNoJit(type, { text: "frooky" });

      // The function returns the value in memory.
      const [event] = await eventsOf(swiftHook(CATALOG, "passGeneric"), (address) =>
        new NativeFunction(address, Array(4).fill("uint64") as any, ["pointer", "pointer"])(secret.handle, type.handle),
      );

      const shown = { type: qualifiedName, value: { text: "frooky" } };
      expect([event.argsIn, event.returnValue]).toEqual([[shown], shown]);
    });

    it("decodes each call of a generic function by the types of that call", async () => {
      const values = [
        instanceFromJSNoJit(metadataOf(Swift.type("Swift.Int")!), int64(7)),
        instanceFromJSNoJit(metadataOf(Swift.type("Swift.String")!), "frooky"),
      ];

      const events = await eventsOf(
        swiftHook(CATALOG, "passGeneric"),
        (address) => {
          const passGeneric = new NativeFunction(address, Array(4).fill("uint64") as any, ["pointer", "pointer"]);
          for (const { handle, metadata } of values) passGeneric(handle, metadata.handle);
        },
        (events) => events.length >= 2,
      );

      const shown = [
        { type: "Swift.Int", value: 7 },
        { type: "Swift.String", value: "frooky" },
      ];
      expect(events.slice(-2).map(({ argsIn, returnValue }) => [argsIn, returnValue])).toEqual(shown.map((value) => [[value], value]));
    });

    describe("of a generic function that gets values in registers", () => {
      type Args = [NativePointer, NativePointer, NativePointer];

      // The app can call these functions too.
      const eventOfCall = async (type: string, method: string, args: Args, isCall: (event: SwiftHookEvent) => boolean) => {
        const call = (address: NativePointer) => new NativeFunction(address, "pointer", ["pointer", "pointer", "pointer"])(...args);
        return (await eventsOf(swiftHook(type, method), call, (events) => events.some(isCall))).find(isCall)!;
      };
      const metadataOfName = (name: string) => metadataOf(Swift.type(name)!).handle;

      itWithInterceptor("decodes those of types whose layout is the same for every type argument", async () => {
        const numbers = Memory.alloc(16).writeS64(7);
        const int = metadataOfName("Swift.Int");

        const array = await eventOfCall("Swift.ContiguousArray", "init(repeating:count:)", [numbers, ptr(2), int], (event) => firstArg(event) === 7);
        expect([valuesOf([array]), array.returnValue!.type]).toEqual([
          [
            [
              [7, 2],
              [7, 7],
            ],
          ],
          "Swift.ContiguousArray<Swift.Int>",
        ]);

        // Of two words, in front of the type argument.
        const buffer = { _position: numbers.toString(), count: 2 };
        const isCall = (event: SwiftHookEvent) => (firstArg(event) as { _position?: unknown })._position === buffer._position;
        const event = await eventOfCall("Swift.UnsafeBufferPointer", "init(_:)", [numbers, ptr(2), int], isCall);
        expect([event.argsIn, event.returnValue]).toEqual([
          [{ type: "Swift.UnsafeMutableBufferPointer<Swift.Int>", value: buffer }],
          { type: "Swift.UnsafeBufferPointer<Swift.Int>", value: buffer },
        ]);
      });

      itWithInterceptor("decodes the objects of a type parameter that can only be a class", async () => {
        const object = ObjC.classes.NSObject.alloc().init() as ObjC.Object;
        const args: Args = [object.handle, metadataOfName("__C.NSObject"), NULL];
        const shown = { type: "__C.NSObject", value: `NSObject@${object.handle}` };
        const isCall = (event: SwiftHookEvent) => firstArg(event) === shown.value;

        // The parameter of the type, of the method, and of the protocol that an extension adds the method to.
        const ofType = await eventOfCall("Swift.Unmanaged", "passUnretained(_:)", args, isCall);
        const ofMethod = await eventOfCall("Swift.UnownedSerialExecutor", "init(ordinary:)", args, isCall);
        const ofProtocol = await eventOfCall("Swift.SerialExecutor", "$sScfsE31isSameExclusiveExecutionContext5otherSbx_tF", args, isCall);

        expect([ofType, ofMethod, ofProtocol].map(({ argsIn }) => argsIn)).toEqual([
          [shown],
          [{ ...shown, name: "ordinary" }],
          [{ ...shown, name: "other" }],
        ]);
        expect(ofType.returnValue).toEqual({ type: "Swift.Unmanaged<__C.NSObject>", value: { _value: shown.value } });
      });
    });

    it("decodes generic functions, constrained generic parameters, and generic CryptoKit HMAC", async () => {
      const generic = await eventsOfCallers(swiftHook(CATALOG, "passGeneric"), ["callGeneric"]);
      const hashable = await eventsOfCallers(swiftHook(CATALOG, "passHashable"), ["callHashable"]);
      const dataProto = await eventsOfCallers(swiftHook(CATALOG, "passDataProtocol"), ["callDataProtocol"]);
      const dataProtoAsHex = await eventsOfCallers(
        swiftHook(CATALOG, "passDataProtocol", {
          params: normalizeInputSwiftParams([["Data", "plaintext"]], { ...DEFAULT_DECODER_SETTINGS, byteFormat: "hex" }),
          returns: { ...DEFAULT_DECODER_SETTINGS, byteFormat: "hex" },
        }),
        ["callDataProtocol"],
      );
      const hmac = await apiEvent(
        swiftHook("CryptoKit.HMAC", "authenticationCode(for:using:)"),
        "callHMAC",
        (e) => e.argsIn?.[0]?.value === "frooky",
      );

      expect([valuesOf(generic), valuesOf(hashable), valuesOf(dataProto), valuesOf(dataProtoAsHex)]).toEqual([
        [[[CATALOG_INT_1], CATALOG_INT_1]],
        [[[CATALOG_INT_1], CATALOG_INT_1]],
        [[["frooky"], "frooky"]],
        [[["0x66726f6f6b79"], "0x66726f6f6b79"]],
      ]);
      expect(generic[0].argsIn).toEqual([{ type: "Swift.Int", value: CATALOG_INT_1 }]);
      expect(dataProtoAsHex[0].argsIn).toEqual([{ type: "Foundation.Data", name: "plaintext", value: "0x66726f6f6b79" }]);
      expect(dataProtoAsHex[0].returnValue).toEqual({ type: "Foundation.Data", value: "0x66726f6f6b79" });
      expect([hmac?.swiftType, hmac?.argsIn?.[0], hmac?.returnValue]).toEqual([
        "CryptoKit.HMAC<CryptoKit.SHA256>",
        { type: "Foundation.Data", name: "for", value: "frooky" },
        {
          type: "CryptoKit.HashedAuthenticationCode<CryptoKit.SHA256>",
          value: { digest: "0xcab77b6a3f1593f0c9248e3fc778828819236ba5d26fbc0eb36b2d72d069d31b" },
        },
      ]);
    });

    it("decodes opaque and class-only existentials", async () => {
      const shape = await eventsOfCallers(swiftHook(CATALOG, "passExistential"), ["callExistential"]);
      const named = await eventsOfCallers(swiftHook(CATALOG, "passClassExistential"), ["callClassExistential"]);

      const square = { type: "MASTestApp.MastgSquare", value: { side: CATALOG_INT_1 } };
      expect(valuesOf(shape)).toEqual([[[square], square]]);
      const { type, value } = named[0].argsIn![0].value as { type: string; value: string };
      expect([type, value.split("@")[0]]).toEqual(["MASTestApp.MastgBox", "MASTestApp.MastgBox"]);
      expect(named[0].returnValue?.value).toEqual(named[0].argsIn![0].value);
    });

    it("shows the values of a type as 'types' of the hook file says, also the one in a protocol or of a generic parameter", async () => {
      const { settings: settingsByType } = readTypes({ MastgSquare: { decoder: { fields: [["side", { decoder: "hex" }]] } } });
      const shape = await eventsOfCallers(swiftHook(CATALOG, "passExistential", { settingsByType }), ["callExistential"]);

      const square = { type: "MASTestApp.MastgSquare", value: { side: "0xa0a0a0a0a0a0a01" } };
      expect(valuesOf(shape)).toEqual([[[square], square]]);

      const intAsHex = readTypes({ Int: { decoder: "hex" } }).settings;
      const generic = await eventsOfCallers(swiftHook(CATALOG, "passGeneric", { settingsByType: intAsHex }), ["callGeneric"]);
      expect(valuesOf(generic)).toEqual([[[square.value.side], square.value.side]]);
    });

    it("decodes arguments passed on the stack and aggregates straddling x7 and sp", async () => {
      const nineInts = await eventsOfCallers(swiftHook(CATALOG, "passNineInts"), ["callNineInts"]);
      const nineDoubles = await eventsOfCallers(swiftHook(CATALOG, "passNineDoubles"), ["callNineDoubles"]);
      const straddling = await eventsOfCallers(swiftHook(CATALOG, "passSevenIntsAndPair"), ["callSevenIntsAndPair"]);

      expect(valuesOf(nineInts)).toEqual([[CATALOG_INTS, CATALOG_INTS[8]]]);
      expect(valuesOf(nineDoubles)).toEqual([[[1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5, 8.5, 9.5], 9.5]]);
      expect(valuesOf(straddling)).toEqual([[[...CATALOG_INTS.slice(0, 7), { a: CATALOG_INTS[7], b: CATALOG_INTS[8] }], CATALOG_INTS[8]]]);
    });

    it("decodes an inout argument on entry and on leave", async () => {
      const events = await eventsOfCallers(swiftHook(CATALOG, "passInoutIncrement"), ["callInoutIncrement"]);

      expect([events[0].argsIn, events[0].argsOut]).toEqual([
        [{ type: "Swift.Int", value: CATALOG_INT_1 }],
        [{ type: "Swift.Int", value: CATALOG_INTS[1] }],
      ]);
    });

    it("decodes an inout argument on entry and on leave also when its param is declared", async () => {
      const params = normalizeInputSwiftParams([["inout Int", "counter"]], DEFAULT_DECODER_SETTINGS);

      const events = await eventsOfCallers(swiftHook(CATALOG, "passInoutIncrement", { params }), ["callInoutIncrement"]);

      expect([events[0].argsIn, events[0].argsOut]).toEqual([
        [{ type: "Swift.Int", name: "counter", value: CATALOG_INT_1 }],
        [{ type: "Swift.Int", name: "counter", value: CATALOG_INTS[1] }],
      ]);
    });
  });

  describe("slice", () => {
    const paramsOf = (...params: Parameters<typeof normalizeInputSwiftParams>[0]) => normalizeInputSwiftParams(params, DEFAULT_DECODER_SETTINGS);

    it("shows as much of what a pointer points to as another parameter says", async () => {
      const bytes = paramsOf(["UnsafeRawPointer", "bytes", { slice: { length: "count" } }], ["Int", "count"]);
      const numbers = paramsOf(["UnsafePointer<Int32>?", "values", { slice: { length: "count" } }], ["Int", "count"]);
      const events = [
        ...(await eventsOfCallers(swiftHook(CATALOG, "passBytes", { params: bytes }), ["callBytes"])),
        ...(await eventsOfCallers(swiftHook(CATALOG, "passInt32s", { params: numbers }), ["callInt32s", "callInt32sNone"])),
      ];

      expect(valuesOf(events)).toEqual([
        [["frooky", 6], 666],
        [[[-1, 7, 9], 3], 15],
        [[null, 0], 0],
      ]);
    });

    it("shows as much of a buffer that the method fills as it returns", async () => {
      const params = paramsOf(["UnsafeMutableRawPointer", "buffer", { direction: "out", slice: { length: "$ret" } }], ["Int", "capacity"]);
      const [event] = await eventsOfCallers(swiftHook(CATALOG, "fillBytes", { params }), ["callFillBytes"]);

      expect(event.argsOut!.map(({ name, value }) => [name, value])).toEqual([["buffer", "frooky"]]);
      expect([event.argsIn!.map(({ value }) => value), event.returnValue?.value]).toEqual([[16], 6]);
    });
  });

  describe("events of async and throwing functions", () => {
    it("records return values and thrown errors of a throwing function", async () => {
      const events = await eventsOfCallers(swiftHook(CATALOG, "passThrowing"), ["callThrowingReturns", "callThrowingThrows"]);

      expect([events[0].returnValue?.value, events[0].exception]).toEqual([CATALOG_INT_1, undefined]);
      expect(events[1].returnValue).toBeUndefined();
      expect(events[1].exception).toEqual({ type: `${TARGET_APP}.MastgAbiError`, value: `${TARGET_APP}.MastgAbiError()` });
    });

    it("shows a parameter with `direction: inout` after a call that throws too", async () => {
      const params = normalizeInputSwiftParams([["Int", "value", { direction: "inout" }], "Bool"], DEFAULT_DECODER_SETTINGS);

      const [event] = await eventsOfCallers(swiftHook(CATALOG, "passThrowing", { params }), ["callThrowingThrows"]);

      expect(event.exception?.type).toBe(`${TARGET_APP}.MastgAbiError`);
      expect(event.argsOut).toEqual([{ type: "Swift.Int", name: "value", value: CATALOG_INT_1 }]);
    });

    it("names the error of a typed throw by its type, also if the caller chooses it", async () => {
      const typed = await eventsOfCallers(swiftHook(CATALOG, "passTypedThrowing"), ["callTypedThrowingReturns", "callTypedThrowingThrows"]);
      const generic = await eventsOfCallers(swiftHook(CATALOG, "passGenericThrowing"), ["callGenericThrowing"]);

      expect([typed[0].returnValue?.value, typed[0].exception]).toEqual([CATALOG_INT_1, undefined]);
      for (const { exception, returnValue } of [typed[1], generic[0]]) {
        expect(returnValue).toBeUndefined();
        expect(exception?.type).toBe(`${TARGET_APP}.MastgLoginError`);
        expect(exception?.value).toContain("locked");
      }
    });

    it("records an async function's argument and return value when it completes after suspending", async () => {
      const events = await eventsOfCallers(swiftHook(CATALOG, "passAsync"), ["callAsync"]);

      expect(valuesOf(events)).toEqual([[[CATALOG_INT_1], CATALOG_INT_1]]);
    });

    // Without a jailbreak only.
    it("records an async call without its result, with one warning, if its continuation can't be hooked", async () => {
      if (canCompileCModule) return;
      const { hooks } = await resolve(swiftHook(CATALOG, "passAsync"));
      const call = await appCaller(CATALOG, "callAsync");
      const events: SwiftHookEvent[] = [];
      const manager = new SwiftHookManager(stackTrace, { addEventToLog: (event: SwiftHookEvent) => events.push(event) } as unknown as AgentContext);
      const resumeParentOf = (context: CpuContext) => (context as Arm64CpuContext).x22.add(8);
      const continuations = new Map<number, NativePointer>();
      const malloc = Module.getGlobalExportByName("malloc");
      // Listeners run in the order they are attached, so only frooky sees the wrong continuation.
      const before = Interceptor.attach(hooks![0].address, function () {
        const resumeParent = resumeParentOf(this.context);
        continuations.set(this.threadId, resumeParent.readPointer());
        resumeParent.writePointer(malloc);
      });
      const warnSpy = spyOn(logger, "warn");
      let after: InvocationListener | undefined;
      try {
        manager.registerHooks(hooks!);
        after = Interceptor.attach(hooks![0].address, function () {
          resumeParentOf(this.context).writePointer(continuations.get(this.threadId)!);
        });
        Interceptor.flush();
        call();
        call();
        await untilHooked(
          () => undefined,
          () => events.length >= 2,
        );

        expect(valuesOf(events)).toEqual([
          [[CATALOG_INT_1], undefined],
          [[CATALOG_INT_1], undefined],
        ]);
        expect(warnSpy.mock.calls.map(([message]) => /without their result/.test(String(message)))).toEqual([true]);
      } finally {
        warnSpy.mockRestore();
        before.detach();
        after?.detach();
        manager.unregisterHooks(hooks!);
      }
    });

    it("records return values and thrown errors of an async throwing function", async () => {
      const callers = [await appCaller(CATALOG, "callAsyncThrowingReturns"), await appCaller(CATALOG, "callAsyncThrowingThrows")];
      const hasReturned = (event: SwiftHookEvent) => event.returnValue !== undefined;
      const hasThrown = (event: SwiftHookEvent) => event.exception !== undefined;
      // The calls complete in any order, also those of an earlier round.
      const events = await eventsOf(
        swiftHook(CATALOG, "passAsyncThrowing"),
        () => callers.forEach((call) => call()),
        (recorded) => recorded.some(hasReturned) && recorded.some(hasThrown),
      );
      const returned = events.find(hasReturned);
      const thrown = events.find(hasThrown);

      expect(events.filter((event) => hasReturned(event) === hasThrown(event))).toEqual([]);
      expect(returned?.returnValue?.value).toBe(CATALOG_INT_1);
      expect(thrown?.returnValue).toBeUndefined();
      expect(thrown?.exception).toEqual({ type: `${TARGET_APP}.MastgAbiError`, value: `${TARGET_APP}.MastgAbiError()` });
    });

    it("records what an async function returns in memory, as a generic value and in d registers", async () => {
      const struct = await eventsOfCallers(swiftHook(CATALOG, "passAsyncFiveInts"), ["callAsyncFiveInts"]);
      const generic = await eventsOfCallers(swiftHook(CATALOG, "passAsyncGeneric"), ["callAsyncGeneric"]);
      const double = await eventsOfCallers(swiftHook(CATALOG, "passAsyncDouble"), ["callAsyncDouble"]);

      for (const [event] of [struct, generic, double]) expect(event.returnValue?.value).toEqual(event.argsIn![0].value);
      expect(valuesOf(generic)).toEqual([[[CATALOG_INT_1], CATALOG_INT_1]]);
      expect(valuesOf(double)).toEqual([[[1.5], 1.5]]);
      expect(Object.values(struct[0].returnValue!.value as object)).toEqual(CATALOG_INTS.slice(0, 5));
    });

    it("records an async function that never suspends, and one that awaits another hooked one", async () => {
      const immediate = await eventsOfCallers(swiftHook(CATALOG, "passAsyncImmediate"), ["callAsyncImmediate"]);
      const nested = await eventsOf(swiftHook(CATALOG, "passAsync*"), await appCaller(CATALOG, "callAsyncNested"), (events) => events.length >= 2);

      expect(valuesOf(immediate)).toEqual([[[CATALOG_INT_1], CATALOG_INT_1]]);
      expect(valuesOf(nested).slice(0, 2)).toEqual([
        [[CATALOG_INT_1], CATALOG_INT_1],
        [[CATALOG_INT_1], CATALOG_INT_1],
      ]);
    });

    describe("of async methods that one hook stands for, as for overloads", () => {
      // The methods of the app have different names, so the test lets their hooks know each other.
      async function recordedTogether(methods: string[], call: () => void, count: number): Promise<SwiftHookEvent[]> {
        const resolved = await Promise.all(methods.map((method) => resolve(swiftHook(CATALOG, method))));
        const hooks = resolved.flatMap(({ hooks }) => hooks!);
        for (const hook of hooks) hook.sameHookCalls = hooks[0].sameHookCalls;
        const events: SwiftHookEvent[] = [];
        const manager = new SwiftHookManager(stackTrace, { addEventToLog: (event: SwiftHookEvent) => events.push(event) } as unknown as AgentContext);
        try {
          expect(manager.registerHooks(hooks)).toBe(hooks.length);
          Interceptor.flush();
          call();
          await waitUntil(() => events.length >= count);
          return events;
        } finally {
          manager.unregisterHooks(hooks);
        }
      }

      it("records the calls that start while others wait on the same threads", async () => {
        const [callMany, callOther] = [await appCaller(CATALOG, "callAsyncMany"), await appCaller(CATALOG, "callAsync")];
        const others = 20;

        const events = await recordedTogether(
          ["passAsyncIndex", "passAsync"],
          () => {
            callMany();
            for (let i = 0; i < others; i++) callOther();
          },
          100 + others,
        );

        expect(events.filter(({ method }) => method === "passAsync(_:)").length).toBe(others);
      });

      it("records a call once if it awaits another of these methods", async () => {
        const [callNested, callImmediate] = [await appCaller(CATALOG, "callAsyncNested"), await appCaller(CATALOG, "callAsyncImmediate")];

        const events = await recordedTogether(
          ["passAsyncNested", "passAsyncImmediate"],
          () => {
            callNested();
            callImmediate();
          },
          2,
        );

        expect(events.map(({ method }) => method).sort()).toEqual(["passAsyncImmediate(_:)", "passAsyncNested(_:)"]);
      });
    });

    it("records the result of each of many async calls at once", async () => {
      const call = await appCaller(CATALOG, "callAsyncMany");
      // Only one batch, so that a lost call isn't hidden by one of the next batch.
      let started = false;
      const events = await eventsOf(
        swiftHook(CATALOG, "passAsyncIndex"),
        () => {
          if (!started) call();
          started = true;
        },
        (recorded) => recorded.length >= 100,
      );

      expect(events.filter((event) => event.returnValue?.value !== event.argsIn![0].value)).toEqual([]);
      expect(new Set(events.map((event) => event.argsIn![0].value)).size).toBe(100);
    });
  });

  describe("events of Apple's frameworks", () => {
    it("decodes Foundation's Data as text when printable, a Date as ISO 8601 and a URL, passed by address, as its absolute string", async () => {
      const data = await eventsOfCallers(swiftHook(CATALOG, "passData"), ["callData"]);
      const date = await eventsOfCallers(swiftHook(CATALOG, "passDate"), ["callPassDate"]);
      const url = await eventsOfCallers(swiftHook(CATALOG, "passURL"), ["callPassURL"]);

      expect([valuesOf(data), valuesOf(date), valuesOf(url)]).toEqual([
        [[["frooky"], "frooky"]],
        [[["2001-01-01T00:00:01.500Z"], "2001-01-01T00:00:01.500Z"]],
        [[["https://mas.owasp.org/MASTG/"], "https://mas.owasp.org/MASTG/"]],
      ]);
    });

    it("decodes Foundation's Data with decoder: hex up to maxLength bytes", async () => {
      const returns = { ...DEFAULT_DECODER_SETTINGS, decoder: "hex" as const, maxLength: 3 };
      const events = await eventsOfCallers(
        swiftHook(CATALOG, "passData", { params: normalizeInputSwiftParams(["Data"], DEFAULT_DECODER_SETTINGS), returns }),
        ["callData"],
      );

      expect(events[0].returnValue).toEqual({ type: "Foundation.Data", value: "0x66726f..." });
    });

    it(
      "decodes the Optional<URL> Foundation.URL.init(string:) returns at x8",
      async () => {
        const events = await eventsOfApi(
          swiftHook("Foundation.URL", "init(string:)"),
          "callURL",
          (event) => event.argsIn![0].value === "https://mas.owasp.org/?token=abc",
        );

        expect(events.map((event) => [event.argsIn![0].value, event.returnValue?.value])).toContainEqual([
          "https://mas.owasp.org/?token=abc",
          "https://mas.owasp.org/?token=abc",
        ]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the URL and the options of Foundation.Data.write(to:options:)",
      async () => {
        const isWrite = (event: SwiftHookEvent) => String(event.argsIn![0].value).endsWith("/frooky-swift.txt");
        const events = await eventsOfApi(swiftHook("Foundation.Data", "write(to:options:)"), "callDataWrite", isWrite);

        const written = events.find(isWrite);
        expect(written?.argsIn!.map((arg) => [arg.name, arg.type])).toEqual([
          ["to", "Foundation.URL"],
          ["options", "__C.NSDataWritingOptions"],
        ]);
        expect([String(written?.argsIn![0].value).startsWith("file:///"), written?.argsIn![1].value]).toEqual([true, 0]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the parts of an API request: URLComponents, URLQueryItem, URLRequest and the header set on it",
      async () => {
        const components = await apiEvent(
          swiftHook("Foundation.URLComponents", "init(string:)"),
          "callURLRequest",
          (event) => firstArg(event) === "https://mas.owasp.org/api",
        );
        const item = await apiEvent(
          swiftHook("Foundation.URLQueryItem", "init(name:value:)"),
          "callURLRequest",
          (event) => firstArg(event) === "api_key",
        );
        const request = await apiEvent(swiftHook("Foundation.URLRequest", "init(url:cachePolicy:timeoutInterval:)"), "callURLRequest", (event) =>
          String(firstArg(event)).startsWith("https://mas.owasp.org/api?"),
        );
        const header = await apiEvent(swiftHook("Foundation.URLRequest", "setValue(_:forHTTPHeaderField:)"), "callURLRequest", (event) =>
          String(firstArg(event)).startsWith("Bearer "),
        );

        expect([components?.argsIn, components?.returnValue?.type]).toEqual([
          [{ type: "Swift.String", name: "string", value: "https://mas.owasp.org/api" }],
          "Swift.Optional<Foundation.URLComponents>",
        ]);
        expect(String(components?.returnValue?.value)).toMatch(/mas\.owasp\.org/);
        expect(item?.argsIn?.map((arg) => arg.value)).toEqual(["api_key", "s3cr3t"]);
        expect(String(item?.returnValue?.value)).toMatch(/s3cr3t/);
        expect(request?.argsIn?.map((arg) => [arg.name, arg.value])).toEqual([
          ["url", "https://mas.owasp.org/api?api_key=s3cr3t"],
          ["cachePolicy", 1],
          ["timeoutInterval", 30],
        ]);
        expect(String(request?.returnValue?.value)).toMatch(/api_key=s3cr3t/);
        expect(valuesOf(header ? [header] : [])).toEqual([[["Bearer frooky-token", "Authorization"], null]]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the path Foundation.URL.appendingPathComponent(_:) gets and the URL it returns at x8",
      async () => {
        const event = await apiEvent(
          swiftHook("Foundation.URL", "appendingPathComponent(_:)"),
          "callAppendPath",
          (e) => firstArg(e) === "frooky-secret.key",
        );

        expect(String(event?.returnValue?.value)).toMatch(/^file:\/\/\/.*\/frooky-secret\.key$/);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the file Foundation.Data.init(contentsOf:options:) reads and its contents as text",
      async () => {
        const event = await apiEvent(swiftHook("Foundation.Data", "init(contentsOf:options:)"), "callReadFile", (e) =>
          String(firstArg(e)).endsWith("/frooky-read.txt"),
        );

        expect([event?.argsIn?.[1]?.value, event?.returnValue]).toEqual([0, { type: "Foundation.Data", value: "frooky file" }]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "records the error of Foundation.Data.init(contentsOf:options:) for a missing file instead of a return value",
      async () => {
        const event = await apiEvent(swiftHook("Foundation.Data", "init(contentsOf:options:)"), "callReadMissingFile", (e) =>
          String(firstArg(e)).endsWith("/frooky-missing.txt"),
        );

        expect([event?.exception?.type, event?.returnValue]).toEqual(["NSCocoaErrorDomain", undefined]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the bytes Foundation.Data.init(base64Encoded:options:) decodes",
      async () => {
        const event = await apiEvent(swiftHook("Foundation.Data", "init(base64Encoded:options:)"), "callBase64", (e) => firstArg(e) === "ZnJvb2t5");

        expect(event?.returnValue).toEqual({ type: "Swift.Optional<Foundation.Data>", value: "frooky" });
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    // Apple's frameworks have only the dispatch thunk's symbol (`...Tj`) for this method on a device, and both in the simulator.
    for (const method of ["encode(_:)", "$s10Foundation11JSONEncoderC6encodeyAA4DataVxKSERzlFTj"]) {
      it(
        `decodes the value Foundation.JSONEncoder encodes and the JSON it returns, hooked as ${method}`,
        async () => {
          const event = await apiEvent(
            swiftHook("Foundation.JSONEncoder", method),
            "callJSONEncoder",
            (e) => e.returnValue?.value === '{"token":"frooky-token","user":"admin"}',
          );

          expect(firstArg(event!)).toEqual({ token: "frooky-token", user: "admin" });
        },
        RECORD_TEST_TIMEOUT_MS,
      );
    }

    it(
      "decodes the string Foundation.UUID.init(uuidString:) parses and the UUID it returns",
      async () => {
        const uuid = "E621E1F8-C36C-495A-93FC-0C247A3E6E5F";
        const event = await apiEvent(swiftHook("Foundation.UUID", "init(uuidString:)"), "callUUID", (e) => firstArg(e) === uuid);

        expect(event?.returnValue?.type).toBe("Swift.Optional<Foundation.UUID>");
        expect(event?.returnValue?.value).toBe(uuid);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the plaintext CryptoKit's AES.GCM.open(_:using:) returns, its sealed box and key by address",
      async () => {
        const event = await apiEvent(
          swiftHook("CryptoKit.AES.GCM", "open(_:using:)"),
          "callAESGCMOpen",
          (e) => e.returnValue?.value === "frooky secret",
        );

        expect(event?.argsIn?.map((arg) => [arg.type, arg.name, typeof arg.value])).toEqual([
          ["CryptoKit.AES.GCM.SealedBox", undefined, "object"],
          ["CryptoKit.SymmetricKey", "using", "object"],
        ]);
        expect(event?.returnValue?.type).toBe("Foundation.Data");
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes Foundation.Data and Optional<Foundation.Data> as UTF-8 text with decoder: string",
      async () => {
        const openEvent = await apiEvent(
          swiftHook("CryptoKit.AES.GCM", "open(_:using:)", {
            params: normalizeInputSwiftParams(["AES.GCM.SealedBox", "SymmetricKey"], DEFAULT_DECODER_SETTINGS),
            returns: { ...DEFAULT_DECODER_SETTINGS, decoder: "string" },
          }),
          "callAESGCMOpen",
          (e) => e.returnValue?.value === "frooky secret",
        );
        expect(openEvent?.returnValue).toEqual({ type: "Foundation.Data", value: "frooky secret" });

        const base64Event = await apiEvent(
          swiftHook("Foundation.Data", "init(base64Encoded:options:)", {
            params: normalizeInputSwiftParams(["String", "Data.Base64DecodingOptions"], DEFAULT_DECODER_SETTINGS),
            returns: { ...DEFAULT_DECODER_SETTINGS, decoder: "string" },
          }),
          "callBase64",
          (e) => firstArg(e) === "ZnJvb2t5",
        );
        expect(base64Event?.returnValue).toEqual({ type: "Swift.Optional<Foundation.Data>", value: "frooky" });
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes Foundation.Calendar.date(byAdding:value:to:wrappingComponents:), whose types frooky knows from their metadata alone",
      async () => {
        const event = await apiEvent(
          swiftHook("Foundation.Calendar", "date(byAdding:value:to:wrappingComponents:)"),
          "callCalendarAdd",
          (e) => e.argsIn?.[1]?.value === 7 && e.argsIn?.[2]?.value === "2001-01-01T00:00:00.000Z",
        );

        expect(event?.argsIn?.map((arg) => [arg.type, arg.name, arg.value])).toEqual([
          ["Foundation.Calendar.Component", "byAdding", "day"],
          ["Swift.Int", "value", 7],
          ["Foundation.Date", "to", "2001-01-01T00:00:00.000Z"],
          ["Swift.Bool", "wrappingComponents", false],
        ]);
        expect(event?.returnValue).toEqual({ type: "Swift.Optional<Foundation.Date>", value: "2001-01-08T00:00:00.000Z" });
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the Range<Int>, a @frozen struct of the standard library, Foundation.Calendar.range(of:in:for:) returns",
      async () => {
        const event = await apiEvent(
          swiftHook("Foundation.Calendar", "range(of:in:for:)"),
          "callCalendarRange",
          (e) => e.argsIn?.[2]?.value === "2001-01-01T00:00:00.000Z",
        );

        expect(event?.argsIn?.map((arg) => [arg.name, arg.value])).toEqual([
          ["of", "day"],
          ["in", "month"],
          ["for", "2001-01-01T00:00:00.000Z"],
        ]);
        expect(event?.returnValue).toEqual({ type: "Swift.Optional<Swift.Range<Swift.Int>>", value: { lowerBound: 1, upperBound: 32 } });
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes Foundation.TimeZone.init(identifier:), its Optional<TimeZone> returned at x8 as the NSTimeZone it bridges to",
      async () => {
        const event = await apiEvent(swiftHook("Foundation.TimeZone", "init(identifier:)"), "callTimeZone", (e) => firstArg(e) === "Europe/Zurich");

        expect(event?.returnValue?.type).toBe("Swift.Optional<Foundation.TimeZone>");
        expect(String(event?.returnValue?.value)).toMatch(/Europe\/Zurich/);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the String Foundation.Data.base64EncodedString(options:) returns, its options imported from C",
      async () => {
        const event = await apiEvent(
          swiftHook("Foundation.Data", "base64EncodedString(options:)"),
          "callBase64Encode",
          (e) => e.returnValue?.value === "ZnJvb2t5IGtleQ==",
        );

        expect([event?.argsIn, event?.returnValue]).toEqual([
          [{ type: "__C.NSDataBase64EncodingOptions", name: "options", value: 33 }],
          { type: "Swift.String", value: "ZnJvb2t5IGtleQ==" },
        ]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes embedded framework methods whose mangled type names use word substitutions",
      async () => {
        const initEvent = await apiEvent(
          swiftHook("MastgSDK.MastgAnalytics", "init(apiKey:)"),
          "callAnalytics",
          (e) => firstArg(e) === "frooky-api-key",
        );
        const trackEvent = await apiEvent(
          swiftHook("MastgSDK.MastgAnalytics", "track(event:properties:)"),
          "callAnalytics",
          (e) => firstArg(e) === "login",
        );
        const vaultEvent = await apiEvent(
          swiftHook("MastgSDK.MastgTokenVault", "store(token:account:)"),
          "callTokenVault",
          (e) => firstArg(e) === "frooky-token",
        );

        expect(initEvent?.argsIn).toEqual([{ type: "Swift.String", name: "apiKey", value: "frooky-api-key" }]);
        expect(initEvent?.returnValue?.value).toBe(`MastgSDK.MastgAnalytics@${initEvent?.objectId}`);
        for (const event of [initEvent, trackEvent]) expect(event?.objectId).toMatch(/^0x[0-9a-f]+$/);
        expect([trackEvent?.argsIn, trackEvent?.returnValue]).toEqual([
          [
            { type: "Swift.String", name: "event", value: "login" },
            { type: "Swift.Dictionary<Swift.String, Swift.String>", name: "properties", value: { user: "admin" } },
          ],
          { type: "Swift.Bool", value: true },
        ]);
        expect([vaultEvent?.methodType, vaultEvent?.argsIn, vaultEvent?.returnValue]).toEqual([
          "static",
          [
            { type: "Swift.String", name: "token", value: "frooky-token" },
            { type: "Swift.String", name: "account", value: "admin" },
          ],
          { type: "Swift.String", value: "vault/admin/12" },
        ]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );
  });
});
