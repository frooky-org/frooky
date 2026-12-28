import { FrookyAgent } from "../../src/FrookyAgent";
import { moduleRegistry } from "../../src/shared/gum/moduleRegistry";
import { moduleExports } from "../../src/shared/native/hook/nativeAddressResolver";
import type { Decodable } from "../../src/shared/decoders/framework/decodable";
import type { PlatformSpec } from "../../src/shared/entryPoint";
import type { InputFrookyConfig } from "../../src/shared/input/frookyConfig";
import type { Hook } from "../../src/shared/hook/hook";
import { compileNamePattern } from "../../src/shared/namePattern";
import { sleepMilliseconds } from "../../src/shared/utils";
import { clockReader } from "./clock";
import { runOnNewThread } from "./harness";

export type InstallCase = {
  name: string;
  hookCollections: object[];
  // No class matches, so the time is that of the search.
  matchesNothing?: boolean;
  // Every hook has to work. A wildcard also finds functions that are too short for a hook.
  needsAll?: boolean;
};

// `installNs` has `decodersNs` in it, and that has `newDecodersNs` in it: the decoders of the first value of each type. `values` are all
// parameters and return values.
export type InstallResult = {
  name: string;
  hooks: number;
  types: number;
  values: number;
  totalNs: number;
  installNs: number;
  decodersNs: number;
  newDecodersNs: number;
  longestWaitNs: number;
};

// What frooky searches for a wildcard: the classes, types or libraries that match it, or all if none does, and the methods or functions
// that it compares with a wildcard in their name.
export type LookupSize = { types?: number; members?: number };
export type FindTypes = (collection: Record<string, unknown>, matchesNothing: boolean) => { countMembers: () => number }[] | number;

const CONFIG_ID = "benchmark";
const PAUSE_US = 1000;

const usleep = new NativeFunction(Module.getGlobalExportByName("usleep"), "int", ["uint"]);

// A thread that needs the JavaScript lock every millisecond, as a thread of the app does that calls hooked functions.
async function watchLongestWait(): Promise<{ reset: () => void; stop: () => Promise<number> }> {
  let running = true;
  let longestNs = 0;
  const finished = runOnNewThread(() => {
    const now = clockReader();
    let start = now();
    while (running) {
      usleep(PAUSE_US);
      const end = now();
      longestNs = Math.max(longestNs, end - start - PAUSE_US * 1000);
      start = end;
    }
  });
  await sleepMilliseconds(50);
  return {
    reset: () => (longestNs = 0),
    async stop() {
      await sleepMilliseconds(5);
      running = false;
      await finished;
      return longestNs;
    },
  };
}

// The first of them alone, the first of each class, and all, e.g. `java: 100 methods of 10 classes`. What differs between the three is
// the time of a class and of a method.
export function casesOf(
  kind: string,
  [member, place]: [member: string, place: string],
  targets: Record<string, unknown[]>,
  collectionOf: (target: string, hooks: unknown[]) => object,
): InstallCase[] {
  const collections = (places: number, members: number) =>
    Object.entries(targets)
      .slice(0, places)
      .map(([target, hooks]) => collectionOf(target, hooks.slice(0, members)));
  return [
    { name: `${kind}: 1 ${member}`, hookCollections: collections(1, 1), needsAll: true },
    { name: `${kind}: 10 ${member}s of 10 ${place}`, hookCollections: collections(10, 1), needsAll: true },
    { name: `${kind}: 100 ${member}s of 10 ${place}`, hookCollections: collections(10, 10), needsAll: true },
  ];
}

// The other kinds have the types of their methods. A native hook only knows those that it declares, here three of these in turns.
const C_TYPES = ["int", "const char *", "size_t", "void *", "unsigned int", "const void *", "long", "uint8_t *", "double", "char *"];

export function functionCases(functionsOfLibraries: Record<string, string[]>): InstallCase[] {
  let next = 0;
  const type = () => C_TYPES[next++ % C_TYPES.length];
  const declared = Object.entries(functionsOfLibraries).map(([module, names]) => [
    module,
    names.map((symbol) => ({
      symbol,
      params: [
        [type(), "first"],
        [type(), "second"],
      ],
      returns: type(),
    })),
  ]);
  return casesOf("native", ["function", "libraries"], Object.fromEntries(declared), (module, hooks) => ({ module, hooks }));
}

function findModules({ module: name }: Record<string, unknown>, matchesNothing: boolean): ReturnType<FindTypes> {
  const modules = [...moduleRegistry.modules()];
  if (matchesNothing) return modules.length;
  const pattern = compileNamePattern(name as string);
  return modules
    .filter((module) => pattern.test(module.name))
    .map((module) => ({ countMembers: () => moduleExports(module, true).functions().length }));
}

function lookupSizeOf({ hookCollections, matchesNothing = false }: InstallCase, findTypes: FindTypes): LookupSize {
  const collection = hookCollections[0] as Record<string, unknown> & { hooks: unknown[] };
  const scope = collection.module ?? collection.javaClass ?? collection.objcClass ?? collection.swiftType;
  const hasTypePattern = String(scope).includes("*") || collection.includeSubclasses === true;
  const hasMemberPattern = String(collection.hooks[0]).includes("*");
  if (!hasTypePattern && !hasMemberPattern) return {};
  const types = (collection.module ? findModules : findTypes)(collection, matchesNothing);
  if (typeof types === "number") return { types };
  return {
    ...(hasTypePattern && { types: types.length }),
    ...(hasMemberPattern && { members: types.reduce((sum, { countMembers }) => sum + countMembers(), 0) }),
  };
}

// Serves one measurement per script, so that all caches of the agent and its bridges are empty, as when frooky starts.
export function createInstallExports(spec: PlatformSpec, cases: InstallCase[], findTypes: FindTypes): RpcExports {
  let agent: FrookyAgent | undefined;
  const createAgent = () =>
    (agent = new FrookyAgent({
      platform: spec.platform,
      hookKinds: spec.hookKinds(),
      stackTrace: spec.stackTrace,
      readiness: spec.readiness(),
      logLevel: "error",
      sendEvents() {},
    }));

  return {
    // As on an iPhone without a jailbreak: frooky swizzles Objective-C methods.
    disableCModule() {
      (Process as { codeSigningPolicy: CodeSigningPolicy }).codeSigningPolicy = "required";
    },
    caseNames: () => cases.map(({ name }) => name),
    lookupSize: (index: number): LookupSize => lookupSizeOf(cases[index], findTypes),
    async install(index: number): Promise<InstallResult> {
      const { name, hookCollections, matchesNothing = false, needsAll = false } = cases[index];
      const agent = createAgent();
      // Releasing the JavaScript lock, also for a moment, writes the pending hooks into memory, and frooky writes many at once.
      const now = clockReader();
      let installNs = 0;
      let decodersNs = 0;
      let failed = 0;
      const decoders: { decodable: Decodable; time: number }[] = [];
      let flushes = false;
      const timed = <T>(install: () => T): T => {
        const start = now();
        try {
          return install();
        } finally {
          installNs += now() - start;
        }
      };
      // Runs after all hooks that frooky installs without releasing the lock.
      const flushAfterBatch = () => {
        if (flushes) return;
        flushes = true;
        void Promise.resolve().then(() => {
          flushes = false;
          timed(() => Interceptor.flush());
        });
      };
      for (const kind of ["java", "native", "objc", "swift"] as const) {
        const manager = agent.hookManager(kind);
        if (!manager) continue;
        const registerHooks = manager.registerHooks.bind(manager);
        manager.registerHooks = (hooks: Hook[], source?: string) => {
          flushAfterBatch();
          const installed = timed(() => registerHooks(hooks, source));
          failed += hooks.length - installed;
          return installed;
        };
        const resolver = manager as unknown as { resolveDecoder: (decodable: Decodable) => unknown };
        const resolveDecoder = resolver.resolveDecoder.bind(manager);
        resolver.resolveDecoder = (decodable) => {
          const start = now();
          try {
            return resolveDecoder(decodable);
          } finally {
            const time = now() - start;
            decodersNs += time;
            decoders.push({ decodable, time });
          }
        };
      }
      await agent.targetReady;
      const waits = await watchLongestWait();

      waits.reset();
      const start = now();
      await agent.loadFrookyConfig({ hookCollections } as InputFrookyConfig, CONFIG_ID);
      timed(() => Interceptor.flush());
      const end = now();
      const longestWaitNs = await waits.stop();

      // After the measurement, as it takes a while itself.
      const firstOfType = new Map<string, number>();
      for (const { decodable, time } of decoders) {
        const key = JSON.stringify([decodable.type, decodable.settings]);
        if (!firstOfType.has(key)) firstOfType.set(key, time);
      }

      const statistics = agent.hookStatistics();
      const states = [...new Set(statistics.map(({ state }) => state))];
      const expected = matchesNothing ? "waiting" : "installed";
      if (states.length !== 1 || states[0] !== expected) throw new Error(`${states.join(", ") || "no hook"} instead of ${expected}`);
      const missing = statistics.find(({ overloads }) => overloads === 0);
      if (missing) throw new Error(`${missing.target} isn't hooked`);
      if (needsAll && failed > 0) throw new Error(`${failed} of the hooks failed`);
      return {
        name,
        hooks: matchesNothing ? 0 : statistics.reduce((sum, { overloads }) => sum + (overloads ?? 1), 0),
        types: firstOfType.size,
        values: decoders.length,
        totalNs: end - start,
        installNs,
        decodersNs,
        newDecodersNs: [...firstOfType.values()].reduce((sum, time) => sum + time, 0),
        longestWaitNs,
      };
    },
    async detach() {
      await agent?.prepareDetach();
      // The watching thread still returns through its callback.
      await sleepMilliseconds(50);
    },
  };
}
