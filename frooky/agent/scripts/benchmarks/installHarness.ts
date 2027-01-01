import type Java from "frida-java-bridge";
import { FrookyAgent } from "../../src/FrookyAgent";
import type { Decodable } from "../../src/shared/decoders/framework/decodable";
import type { PlatformSpec } from "../../src/shared/entryPoint";
import type { InputFrookyConfig } from "../../src/shared/input/frookyConfig";
import type { Hook } from "../../src/shared/hook/hook";
import { clockReader } from "./clock";

export type InstallCase = {
  name: string;
  hookCollections: object[];
  // Every hook has to work. A wildcard also finds functions that are too short for a hook.
  needsAll?: boolean;
};

// `installNs` has `decodersNs` and `attachNs` in it, and `decodersNs` has `newDecodersNs` in it: the decoders of the first value
// of each type. `exceptionsNs` is outside `installNs`. `values` are all parameters and return values.
export type InstallResult = {
  name: string;
  hooks: number;
  values: number;
  totalNs: number;
  exceptionsNs: number;
  installNs: number;
  attachNs: number;
  firstPrepareNs: number;
  firstAttachNs: number;
  decodersNs: number;
  newDecodersNs: number;
};

const CONFIG_ID = "benchmark";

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

// Serves one measurement per script, so that all caches of the agent and its bridges are empty, as when frooky starts.
export function createInstallExports(spec: PlatformSpec, cases: InstallCase[], prepareClass?: (javaClass: Java.Wrapper) => void): RpcExports {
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
    arch: () => Process.arch,
    caseNames: () => cases.map(({ name }) => name),
    async install(index: number): Promise<InstallResult> {
      const { name, hookCollections, needsAll = false } = cases[index];
      const agent = createAgent();
      // Releasing the JavaScript lock, also for a moment, writes the pending hooks into memory, and frooky writes many at once.
      const now = clockReader();
      let exceptionsNs = 0;
      let installNs = 0;
      let attachNs = 0;
      let firstPrepareNs = 0;
      let firstAttachNs = 0;
      let decodersNs = 0;
      let failed = 0;
      let installedSoFar = 0;
      let measuringInstall = false;
      let inExceptions = false;
      let inAttach = false;
      let inFirstHook = false;
      const decoders: { decodable: Decodable; time: number }[] = [];
      let flushes = false;
      const timedExceptions = <T>(run: () => T): T => {
        inExceptions = true;
        const start = now();
        try {
          return run();
        } finally {
          inExceptions = false;
          exceptionsNs += now() - start;
        }
      };
      const timedInstall = <T>(run: () => T): T => {
        const prev = measuringInstall;
        measuringInstall = true;
        const start = now();
        try {
          return run();
        } finally {
          measuringInstall = prev;
          if (!prev) installNs += now() - start;
        }
      };
      const timedAttach = <T>(run: () => T): T => {
        if (inExceptions || inAttach) return run();
        inAttach = true;
        const start = now();
        try {
          return run();
        } finally {
          const dt = now() - start;
          attachNs += dt;
          if (inFirstHook) firstAttachNs += dt;
          inAttach = false;
        }
      };
      const globals = globalThis as { Interceptor: typeof Interceptor };
      const origInterceptor = globals.Interceptor;
      globals.Interceptor = Object.create(origInterceptor, {
        attach: {
          value: (target: NativePointerValue, callbacksOrProbe: InvocationListenerCallbacks | InstructionProbeCallback, data?: NativePointerValue) =>
            measuringInstall
              ? timedAttach(() => origInterceptor.attach(target, callbacksOrProbe, data))
              : origInterceptor.attach(target, callbacksOrProbe, data),
        },
        flush: {
          value: () => (measuringInstall ? timedAttach(() => origInterceptor.flush()) : origInterceptor.flush()),
        },
      });
      // Runs after all hooks that frooky installs without releasing the lock.
      const flushAfterBatch = () => {
        if (flushes) return;
        flushes = true;
        void Promise.resolve().then(() => {
          flushes = false;
          timedInstall(() => globals.Interceptor.flush());
        });
      };
      for (const kind of ["java", "native", "objc", "swift"] as const) {
        const manager = agent.hookManager(kind);
        if (!manager) continue;
        if (kind === "native") {
          const nativeManager = manager as unknown as { watchExceptions: () => void };
          const watchExceptions = nativeManager.watchExceptions.bind(manager);
          nativeManager.watchExceptions = () => timedExceptions(watchExceptions);
        } else if (kind === "objc") {
          const { swizzler } = manager as unknown as { swizzler: { add: (...args: unknown[]) => void } };
          const addSwizzle = swizzler.add.bind(swizzler);
          swizzler.add = (...args: unknown[]) => timedAttach(() => addSwizzle(...args));
        } else if (kind === "java") {
          const javaManager = manager as unknown as { hookedOverload: (method: Java.Method, target: string) => unknown };
          const hookedOverload = javaManager.hookedOverload.bind(manager);
          javaManager.hookedOverload = (method, target) => {
            // frooky's own part, which hookedOverload() doesn't do again.
            prepareClass?.(method.holder);
            return timedAttach(() => hookedOverload(method, target));
          };
        }
        const registerHooks = manager.registerHooks.bind(manager);
        const registerBatch = (batch: Hook[], source?: string): number => {
          const decodersBefore = decodersNs;
          const attachBefore = attachNs;
          const wasFirst = installedSoFar === 0;
          inFirstHook = wasFirst;
          const start = now();
          const installed = timedInstall(() => registerHooks(batch, source));
          const dt = now() - start;
          inFirstHook = false;
          if (wasFirst && installed > 0) {
            firstPrepareNs = Math.max(0, dt - (decodersNs - decodersBefore) - (attachNs - attachBefore));
          }
          installedSoFar += installed;
          failed += batch.length - installed;
          return installed;
        };
        manager.registerHooks = (hooks: Hook[], source?: string) => {
          flushAfterBatch();
          if (installedSoFar === 0 && hooks.length > 1) {
            return registerBatch([hooks[0]], source) + registerBatch(hooks.slice(1), source);
          }
          return registerBatch(hooks, source);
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
      try {
        await agent.targetReady;
        const start = now();
        await agent.updateFrookyConfig({ hookCollections } as InputFrookyConfig, CONFIG_ID);
        timedInstall(() => globals.Interceptor.flush());
        const end = now();

        // After the measurement, as it takes a while itself.
        const firstOfType = new Map<string, number>();
        for (const { decodable, time } of decoders) {
          const key = JSON.stringify([decodable.type, decodable.settings]);
          if (!firstOfType.has(key)) firstOfType.set(key, time);
        }

        const statistics = agent.hookStatistics();
        const states = [...new Set(statistics.map(({ state }) => state))];
        if (states.join() !== "installed") throw new Error(`not hooked: ${states.join(", ") || "no hook"}`);
        const missing = statistics.find(({ overloads }) => overloads === 0);
        if (missing) throw new Error(`${missing.target} isn't hooked`);
        if (needsAll && failed > 0) throw new Error(`${failed} of the hooks failed`);
        return {
          name,
          hooks: statistics.reduce((sum, { overloads }) => sum + (overloads ?? 1), 0),
          values: decoders.length,
          totalNs: end - start,
          exceptionsNs,
          installNs,
          attachNs,
          firstPrepareNs,
          firstAttachNs,
          decodersNs,
          newDecodersNs: [...firstOfType.values()].reduce((sum, time) => sum + time, 0),
        };
      } finally {
        globals.Interceptor = origInterceptor;
      }
    },
    detach: () => agent?.prepareDetach(),
  };
}
