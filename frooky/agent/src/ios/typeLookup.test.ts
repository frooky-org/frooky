import ObjC from "frida-objc-bridge";
import type { LaterHooks, Resolution, Waiting } from "../shared/hook/hookManager";
import { isWaiting } from "../shared/hook/hookManager";
import { sleepMilliseconds } from "../shared/utils";
import type { TypeLookup } from "./typeLookup";
import { lookUpTypes } from "./typeLookup";

async function waitUntil(condition: () => boolean): Promise<void> {
  while (!condition()) await sleepMilliseconds(5);
}

// Frameworks that the target app doesn't load by itself. A framework stays loaded and loads others too, so each test takes
// the next one that isn't. Not every version of iOS has all of them.
const FRAMEWORKS =
  "AdServices DeviceCheck ExternalAccessory IdentityLookup SafetyKit SensorKit ShazamKit SoundAnalysis VideoSubscriberAccount NaturalLanguage " +
  "GameplayKit Speech LinkPresentation AddressBookUI AssetsLibrary CarPlay ClassKit CoreHaptics CoreMIDI CoreMotion CoreSpotlight EventKitUI";
const unusedFrameworks = FRAMEWORKS.split(" ");
const canLoad = new NativeFunction(Module.getGlobalExportByName("dlopen_preflight"), "bool", ["pointer"]);
const frameworkPath = (name: string) => `/System/Library/Frameworks/${name}.framework/${name}`;

function loadAnotherModule(): void {
  const loaded = Process.enumerateModules().map(({ path }) => path);
  for (let name = unusedFrameworks.shift(); name !== undefined; name = unusedFrameworks.shift()) {
    const path = frameworkPath(name);
    if (Process.findModuleByName(name) !== null || !canLoad(Memory.allocUtf8String(path))) continue;
    // The path of a framework can be another name of one that is loaded.
    if (!loaded.includes(Module.load(path).path)) return;
  }
  throw new Error("All frameworks of this test are loaded already");
}

// Loading a framework takes seconds in a freshly booted Simulator, e.g. on a CI runner.
const MODULE_LOAD_TIMEOUT_MS = 30_000;

// what a Resolution that waits for its type waits on
async function waitingOf<T>(resolution: Resolution<T>): Promise<Waiting<T>> {
  const result = await resolution;
  if (!isWaiting(result)) throw new Error("expected the declaration to wait for its type");
  return result;
}

// A lookup of the types in `types`, by name, whose hooks are `<declaration index>:<type>`. The second declaration has none
// for a type named `Unhookable`.
function lookupOf(
  types: Map<string, string>,
  overrides: Partial<TypeLookup<string, string>> = {},
): TypeLookup<string, string> & { finds: number; installed: string[][]; withoutHooks: number[] } {
  const lookup = {
    indices: [0, 1],
    keepMatching: () => false,
    finds: 0,
    installed: [] as string[][],
    withoutHooks: [] as number[],
    find: () => {
      lookup.finds++;
      return new Map(types);
    },
    hooksFor: (index: number, found: string[]) => (index === 1 && found.includes("Unhookable") ? [] : found.map((type) => `${index}:${type}`)),
    warnNoHooks: (index: number) => lookup.withoutHooks.push(index),
    install: (hooks: string[]) => {
      lookup.installed.push(hooks);
      return hooks.length;
    },
    ...overrides,
  };
  return lookup;
}

// LaterHooks that collects what it is given, and `remove()`, which removes every declaration
function collectingLaterHooks(): LaterHooks<string[]> & { added: [number, string[]][]; remove: () => void } {
  const cancellations: (() => void)[] = [];
  let removed = false;
  const later = {
    added: [] as [number, string[]][],
    wanted: () => !removed,
    installed: (index: number, hooks: string[]) => later.added.push([index, hooks]),
    onRemoved: (_index: number, cancel: () => void) => {
      if (removed) cancel();
      else cancellations.push(cancel);
    },
    remove: () => {
      removed = true;
      for (const cancel of cancellations.splice(0)) cancel();
    },
  };
  return later;
}

describe("lookUpTypes()", () => {
  it("resolves the declarations on a loaded type right away", () => {
    const resolutions = lookUpTypes(lookupOf(new Map([["NSURL", "NSURL"]])));

    expect(resolutions).toEqual([["0:NSURL"], ["1:NSURL"]]);
  });

  it("warns about a declaration without hooks", () => {
    const lookup = lookupOf(new Map([["Unhookable", "Unhookable"]]));

    expect(lookUpTypes(lookup)).toEqual([["0:Unhookable"], null]);
    expect(lookup.withoutHooks).toEqual([1]);
  });

  it(
    "doesn't warn if a type of a later module has no hooks, but an earlier one has",
    async () => {
      const types = new Map([["NSData", "NSData"]]);
      const lookup = lookupOf(types, { keepMatching: () => true });
      const later = collectingLaterHooks();

      void lookUpTypes({ ...lookup, laterHooks: later });
      types.set("Unhookable", "Unhookable");
      loadAnotherModule();
      await waitUntil(() => lookup.finds === 2 && later.added.length === 1);

      expect(later.added).toEqual([[0, ["0:Unhookable"]]]);
      expect(lookup.withoutHooks).toEqual([]);
      later.remove();
    },
    MODULE_LOAD_TIMEOUT_MS,
  );

  it(
    "waits for a type until a module load brings it, after the Objective-C runtime registered its classes",
    async () => {
      const [name, objcClass] = [
        ["CoreAudioKit", "CABTMIDICentralViewController"],
        ["CallKit", "CXCallObserver"],
        ["HomeKit", "HMHomeManager"],
      ].find(([name, objcClass]) => Process.findModuleByName(name) === null && !(objcClass in ObjC.classes))!;
      const lookup = lookupOf(new Map(), {
        find: () => (objcClass in ObjC.classes ? new Map([[objcClass, objcClass]]) : new Map()),
      });

      const [first, second] = await Promise.all(lookUpTypes(lookup).map(waitingOf));
      Module.load(frameworkPath(name));

      expect(await first.waiting).toEqual([`0:${objcClass}`]);
      expect(await second.waiting).toEqual([`1:${objcClass}`]);
    },
    MODULE_LOAD_TIMEOUT_MS,
  );

  it(
    "hooks the types a pattern matches in modules that load later, and passes them to LaterHooks",
    async () => {
      const types = new Map([["MyApp.FirstViewModel", "FirstViewModel"]]);
      const lookup = lookupOf(types, { keepMatching: () => true });
      const later = collectingLaterHooks();

      const resolutions = lookUpTypes({ ...lookup, laterHooks: later });
      types.set("MyApp.SecondViewModel", "SecondViewModel");
      loadAnotherModule();
      await waitUntil(() => later.added.length === 2);

      expect(resolutions).toEqual([["0:FirstViewModel"], ["1:FirstViewModel"]]);
      expect(later.added).toEqual([
        [0, ["0:SecondViewModel"]],
        [1, ["1:SecondViewModel"]],
      ]);
      expect(lookup.installed).toEqual([["0:SecondViewModel"], ["1:SecondViewModel"]]);
      later.remove();
    },
    MODULE_LOAD_TIMEOUT_MS,
  );

  it(
    "runs afterModuleLoad after the lookups of a module load that found types, not after one that found none",
    async () => {
      const types = new Map([["MyApp.FirstViewModel", "FirstViewModel"]]);
      const later = collectingLaterHooks();
      let afterLoads = 0;
      const lookup = lookupOf(types, { keepMatching: () => true, afterModuleLoad: () => afterLoads++ });

      void lookUpTypes({ ...lookup, laterHooks: later });
      loadAnotherModule();
      await waitUntil(() => lookup.finds === 2);
      const afterLoadWithoutTypes = afterLoads;
      types.set("MyApp.SecondViewModel", "SecondViewModel");
      loadAnotherModule();
      await waitUntil(() => later.added.length === 2);

      expect([afterLoadWithoutTypes, afterLoads]).toEqual([0, 1]);
      later.remove();
    },
    MODULE_LOAD_TIMEOUT_MS,
  );

  it(
    "stops looking once every declaration of a pattern is removed",
    async () => {
      const types = new Map<string, string>();
      const lookup = lookupOf(types, { keepMatching: () => true });
      const later = collectingLaterHooks();

      const resolutions = lookUpTypes({ ...lookup, laterHooks: later });
      const { waiting } = await waitingOf(resolutions[0]);
      later.remove();
      const findsBeforeLoad = lookup.finds;
      types.set("MyApp.LateViewModel", "LateViewModel");
      loadAnotherModule();
      // the time the lookup after the load would come
      await sleepMilliseconds(300);

      expect(lookup.finds).toBe(findsBeforeLoad);
      expect(await Promise.race([waiting.then(() => "settled"), sleepMilliseconds(100).then(() => "pending")])).toBe("pending");
    },
    MODULE_LOAD_TIMEOUT_MS,
  );

  it(
    "stops looking right away when every declaration was already removed before subscribing",
    async () => {
      const types = new Map<string, string>();
      const lookup = lookupOf(types);
      const later = collectingLaterHooks();
      later.remove();

      void lookUpTypes({ ...lookup, laterHooks: later });
      const findsBeforeLoad = lookup.finds;
      types.set("MyApp.NeverSeen", "NeverSeen");
      loadAnotherModule();
      await sleepMilliseconds(300);

      expect(lookup.finds).toBe(findsBeforeLoad);
    },
    MODULE_LOAD_TIMEOUT_MS,
  );
});
