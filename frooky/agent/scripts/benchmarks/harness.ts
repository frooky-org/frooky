import { FrookyAgent } from "../../src/FrookyAgent";
import { lazy } from "../../src/shared/cache";
import type { BaseEvent } from "../../src/shared/event/baseEvent";
import { serializeEvents } from "../../src/shared/event/eventSender";
import type { PlatformSpec } from "../../src/shared/entryPoint";
import type { InputFrookyConfig } from "../../src/shared/input/frookyConfig";
import { HookManager } from "../../src/shared/hook/hookManager";
import type { InputSettings } from "../../src/shared/input/inputSettings";
import { sleepMilliseconds } from "../../src/shared/utils";
import { CLOCK_MONOTONIC, clockReader } from "./clock";

// Not a call: the line about a hook that is installed or removed.
const HOOK_STATE = /^{[^{]*"type":"hook",/;

export type Calls = "recorded" | "dropped" | "notHooked";

export type BenchmarkCase = {
  name: string;
  calls: Calls;
  // Hooks the target without frooky and returns how to remove the hook.
  attach?: () => () => void;
  // Hooks the target with frooky.
  config?: InputFrookyConfig;
  // Prepares `count` calls of the target from native code. They run on another thread than Frida's JS thread.
  prepareCalls: PrepareCalls;
  runOnThread: RunOnThread;
  // Also measures how long decoding the arguments takes.
  timesDecoding?: boolean;
  // All by default.
  decodes?: DecodedValues;
};

// The parameters by their index.
export type DecodedValues = { params: number[]; returns: boolean };

// Called as often as possible by several threads at once.
export type LoadCase = { name: string; config: InputFrookyConfig; prepareCalls: PrepareCalls };

// Of `stability.py load`, which uses this script too.
export type StressCase = LoadCase & {
  // runOnNewThread() by default.
  runOnOwnThread?: RunOnThread;
  // Events of one prepared call, 0 if the hooks drop it.
  eventsPerCall: number;
  // Tells the events of the prepared calls from those of the app, for functions that the app calls too.
  ownEvent?: RegExp;
  // Removes the hooks and installs them again while the threads call the target.
  reloads?: boolean;
  // Every call runs on a thread of its own, which ends after it.
  shortThreads?: boolean;
  // Runs again and again on a thread of its own during the calls, and returns whether it did its work.
  meanwhile?: () => boolean;
  // Hooks of a library that `meanwhile` loads wait for it.
  hooksMayWait?: boolean;
};

export type PrepareCalls = (count: number) => { call: () => void; dispose?: () => void };
export type RunOnThread = <T>(fn: () => T) => Promise<T>;

export type CaseResult = {
  name: string;
  calls: Calls;
  count: number;
  wallNs: number[];
  decodingNs?: number[];
  recorded?: number;
  dropped?: number;
};

const IS_DARWIN = Process.platform === "darwin";
const clockGettime = new NativeFunction(Module.getGlobalExportByName("clock_gettime"), "int", ["int", "pointer"]);
const pthreadCreate = new NativeFunction(Module.getGlobalExportByName("pthread_create"), "int", ["pointer", "pointer", "pointer", "pointer"]);
const pthreadDetach = new NativeFunction(Module.getGlobalExportByName("pthread_detach"), "int", ["pointer"]);

const QOS_CLASS_USER_INTERACTIVE = 0x21;
const setThreadQos = IS_DARWIN
  ? new NativeFunction(Module.getGlobalExportByName("pthread_set_qos_class_self_np"), "int", ["uint", "int"])
  : undefined;

function readClock(): number {
  const time = Memory.alloc(16);
  clockGettime(CLOCK_MONOTONIC, time);
  return time.readS64().toNumber() * 1e9 + time.add(8).readS64().toNumber();
}

function measure(callTarget: () => void): number {
  const start = readClock();
  callTarget();
  return readClock() - start;
}

const retained = new Set<NativePointer>();

// Frida's JS thread stays free to send events, as it is while an app calls hooked functions.
export function runOnNewThread<T>(fn: () => T): Promise<T> {
  return new Promise((resolve, reject) => {
    const main = new NativeCallback(
      () => {
        try {
          // The priority of the main thread, so that the calls run on a performance core.
          setThreadQos?.(QOS_CLASS_USER_INTERACTIVE, 0);
          const result = fn();
          setTimeout(() => resolve(result), 0);
        } catch (e) {
          setTimeout(() => reject(e), 0);
        }
        // The thread still returns through the callback.
        setTimeout(() => retained.delete(main), 1000);
        return NULL;
      },
      "pointer",
      ["pointer"],
    );
    retained.add(main);
    const thread = Memory.alloc(Process.pointerSize);
    const error = pthreadCreate(thread, NULL, main, NULL);
    if (error !== 0) reject(new Error(`pthread_create failed with ${error}`));
    else pthreadDetach(thread.readPointer());
  });
}

// Each step adds a feature to the hook of the step before it. All cases call the same target with the same values.
export type EndToEndStep = { name: string; settings?: InputSettings; declaration?: object; decodes?: DecodedValues };

export function endToEndCases(
  kind: string,
  target: Pick<BenchmarkCase, "prepareCalls" | "runOnThread" | "attach">,
  configOf: (settings: InputSettings, declaration: object) => InputFrookyConfig,
  steps: EndToEndStep[],
): BenchmarkCase[] {
  const { attach, ...calls } = target;
  let settings: InputSettings = {};
  let declaration: object = {};
  let decodes: DecodedValues | undefined;
  const hooked = steps.map((step) => {
    decodes = step.decodes ?? decodes;
    settings = { ...settings, ...step.settings };
    declaration = { ...declaration, ...step.declaration };
    return { name: step.name, calls: "recorded" as const, config: configOf(settings, declaration), decodes };
  });
  return [{ name: "not hooked", calls: "notHooked" as const }, { name: "Frida alone", calls: "notHooked" as const, attach }, ...hooked].map(
    (benchmarkCase) => ({ ...calls, ...benchmarkCase, name: `${kind} end to end: ${benchmarkCase.name}` }),
  );
}

// Only native hooks decode just what they declare. The others decode all values, so the time of one only shows without the others.
async function withDecodersOf<T>({ params, returns }: DecodedValues, installHooks: () => Promise<T>): Promise<T> {
  type ParamDecoders = { argIndex: number }[];
  const manager = HookManager.prototype as unknown as {
    resolveArgDecoders: (...args: unknown[]) => { in: ParamDecoders; out: ParamDecoders };
    resolveRetTypeDecoder: (...args: unknown[]) => unknown;
  };
  const { resolveArgDecoders, resolveRetTypeDecoder } = manager;
  const decoded = (decoders: ParamDecoders) => decoders.filter(({ argIndex }) => params.includes(argIndex));
  manager.resolveArgDecoders = function (...args) {
    const decoders = resolveArgDecoders.apply(this, args);
    return { in: decoded(decoders.in), out: decoded(decoders.out) };
  };
  if (!returns) manager.resolveRetTypeDecoder = () => undefined;
  try {
    return await installHooks();
  } finally {
    Object.assign(manager, { resolveArgDecoders, resolveRetTypeDecoder });
  }
}

export const onReloadsAndNewThreads = (stressCase: StressCase): StressCase[] => [
  { ...stressCase, name: `${stressCase.name}, hooks reloaded`, reloads: true },
  { ...stressCase, name: `${stressCase.name}, a new thread for every call`, shortThreads: true },
];

const CONFIG_ID = "benchmark";
// Below MAX_EVENT_QUEUE_SIZE, so no event is dropped.
const MAX_RECORDED_CALLS = 8000;
const MAX_CALLS = 1_000_000;
// On x86_64, Frida leaves about one file open for each new thread with a native stack trace, and an app can open 32,768.
const MAX_SHORT_THREADS = 2000;
const CALIBRATION_NS = 2e6;
// The first calls on a thread can cost milliseconds, e.g. to walk its stack for the first time.
const WARM_UP_CALLS = 50;
// Long enough that reading the clock doesn't count.
const REPETITION_NS_PER_CALL = 5e5;
const MIN_REPETITIONS = 5;
const MAX_REPETITIONS = 500;

type Options = { rounds: number; roundMs: number };

type LoadOptions = { threads: number; durationMs: number };
export type LoadResult = { name: string; calls: number; dropped: number };

export type StressResult = {
  name: string;
  calls: number;
  eventsPerCall: number;
  recorded: number;
  dropped: number;
  longestWaitNs: number;
  reloads?: number;
  meanwhile?: number;
  callsAfterwards: number;
  recordedAfterwards: number;
};

// In bytes: what the script, the native code of the app and its Java code use.
export type MemoryUse = { script: number; native: number; java?: number };

const SAME_HEAP_BYTES = 50_000;

const HOOKED_MS = 50;
const UNHOOKED_MS = 10;
const CALLS_AFTERWARDS = 100;
// A slow device may still send events. Waiting ends as soon as all have arrived.
const STRESS_EVENTS_TIMEOUT_MS = 10_000;

const CALLS_AT_ONCE = 20;
const CALM_PAUSE_US = 5000;
const usleep = new NativeFunction(Module.getGlobalExportByName("usleep"), "int", ["uint"]);

type Cases = { calls: () => BenchmarkCase[]; loads: () => LoadCase[]; stress: () => StressCase[] };

export function createBenchmarkExports(spec: PlatformSpec, memoryOfApp: () => Omit<MemoryUse, "script">, cases: Cases): RpcExports {
  let agent: FrookyAgent | undefined;
  let recorded = 0;
  let lastEvent: BaseEvent | undefined;
  let sendsEvents = false;
  let onEventText: ((ndjson: string) => void) | undefined;
  let keepsCalling = false;
  let callers: Promise<{ calls: number; longestWaitNs: number }>[] = [];
  // On an iPhone, a function that was hooked once stays slower without the hook.
  const isHooked = ({ attach, config }: BenchmarkCase) => Number(attach !== undefined || config !== undefined);
  const callCases = lazy(() => cases.calls().sort((a, b) => isHooked(a) - isHooked(b)));
  const loadCases = lazy(cases.loads);
  const stressCases = lazy(cases.stress);

  const frookyAgent = (): FrookyAgent =>
    (agent ??= new FrookyAgent({
      platform: spec.platform,
      hookKinds: spec.hookKinds(),
      stackTrace: spec.stackTrace,
      readiness: spec.readiness(),
      logLevel: "warn",
      sendEvents: (events: BaseEvent[]) => {
        recorded += events.length;
        lastEvent = events.at(-1);
        if (!sendsEvents) return;
        const ndjson = serializeEvents(events);
        onEventText?.(ndjson);
        send(ndjson);
      },
    }));

  async function hook(
    { attach, config, decodes }: Pick<BenchmarkCase, "attach" | "config" | "decodes">,
    mayWait = false,
  ): Promise<() => Promise<void>> {
    if (config) {
      await frookyAgent().targetReady;
      const load = () => frookyAgent().updateFrookyConfig(config, CONFIG_ID);
      await (decodes ? withDecodersOf(decodes, load) : load());
      const states = frookyAgent()
        .hookStatistics()
        .map(({ state }) => state);
      if (states.length === 0 || states.some((state) => state !== "installed" && !(mayWait && state === "waiting")))
        throw new Error(`not hooked: ${states.join(", ") || "no hook"}`);
      return async () => frookyAgent().updateFrookyConfig({ hookCollections: [] }, CONFIG_ID);
    }
    const remove = attach?.();
    Interceptor.flush();
    return async () => {
      remove?.();
      Interceptor.flush();
    };
  }

  function checkDecodedValues({ params, returns }: DecodedValues): void {
    if (!lastEvent) throw new Error("no event");
    const { argsIn = [], returnValue } = JSON.parse(serializeEvents([lastEvent])) as { argsIn?: unknown[]; returnValue?: unknown };
    if (argsIn.length !== params.length || (returnValue !== undefined) !== returns)
      throw new Error(`the event has ${argsIn.length} arguments and ${returnValue === undefined ? "no" : "a"} return value`);
  }

  const filteredCalls = () => (agent?.hookStatistics() ?? []).reduce((sum, { filtered }) => sum + filtered, 0);

  async function settled(read: () => number, expected: number, timeoutMs = 2000): Promise<number> {
    for (let waited = 0; read() < expected && waited < timeoutMs; waited += 20) await sleepMilliseconds(20);
    return read();
  }

  async function wallNsOf({ prepareCalls, runOnThread }: BenchmarkCase, count: number): Promise<number> {
    const [warmUp, measured] = [WARM_UP_CALLS, count].map(prepareCalls);
    try {
      return await runOnThread(() => {
        warmUp.call();
        return measure(measured.call);
      });
    } finally {
      for (const calls of [warmUp, measured]) calls.dispose?.();
    }
  }

  async function callsPerRound(benchmarkCase: BenchmarkCase, roundMs: number): Promise<number> {
    const limit = benchmarkCase.calls === "recorded" ? MAX_RECORDED_CALLS : MAX_CALLS;
    let count = 10;
    for (;;) {
      const wallNs = await wallNsOf(benchmarkCase, count);
      if (wallNs >= CALIBRATION_NS || count >= limit) return Math.max(10, Math.min(limit, Math.round((roundMs * 1e6 * count) / wallNs)));
      count = Math.min(limit, count * 4);
    }
  }

  // Repeats the decoding while a hooked call runs, because only there it has the thread, the registers and the cached JNI environment
  // that it has in a hook.
  async function measureDecoding({ prepareCalls, runOnThread }: BenchmarkCase, { rounds, roundMs }: Options): Promise<number[]> {
    type Method = (this: unknown, ...args: any[]) => unknown;
    const manager = HookManager.prototype as unknown as { decodeArgs: Method; decodeValue: Method };
    const { decodeArgs, decodeValue } = manager;
    const now = clockReader();
    let repetitions = MIN_REPETITIONS;
    let decodingNs = 0;
    let inArguments = false;
    const nsPerCall = async (count: number): Promise<number> => {
      const calls = prepareCalls(count);
      decodingNs = 0;
      try {
        await runOnThread(() => calls.call());
      } finally {
        calls.dispose?.();
      }
      return decodingNs / count;
    };
    manager.decodeArgs = function (...args) {
      inArguments = true;
      try {
        return decodeArgs.apply(this, args);
      } finally {
        inArguments = false;
      }
    };
    manager.decodeValue = function (...args) {
      const decode = () => decodeValue.apply(this, args);
      const result = decode();
      if (!inArguments) return result;
      const start = now();
      for (let i = 0; i < repetitions; i++) decode();
      decodingNs += (now() - start) / repetitions;
      return result;
    };
    try {
      const estimateNs = await nsPerCall(MIN_REPETITIONS);
      repetitions = Math.max(MIN_REPETITIONS, Math.min(MAX_REPETITIONS, Math.ceil(REPETITION_NS_PER_CALL / estimateNs)));
      const count = Math.max(2, Math.round((roundMs * 1e6) / (estimateNs * repetitions)));
      const measured: number[] = [];
      for (let round = 0; round < rounds; round++) measured.push(await nsPerCall(count));
      return measured;
    } finally {
      Object.assign(manager, { decodeArgs, decodeValue });
    }
  }

  return {
    // As on an iPhone without a jailbreak: frooky checks caller filters in JS and swizzles Objective-C methods.
    disableCModule() {
      (Process as { codeSigningPolicy: CodeSigningPolicy }).codeSigningPolicy = "required";
    },
    environment: () => ({ arch: Process.arch, frida: Frida.version }),
    caseNames: () => callCases().map(({ name }) => name),
    loadCaseNames: () => loadCases().map(({ name }) => name),
    // Calls the target on all threads as often as it can. The host counts the events that arrive.
    async load(index: number, { threads, durationMs }: LoadOptions): Promise<LoadResult> {
      const { name, config, prepareCalls } = loadCases()[index];
      sendsEvents = true;
      const unhook = await hook({ config });
      const { eventSender } = agent as unknown as { eventSender: { droppedCount: number; size: number } };
      const busyCalls = Array.from({ length: threads }, () => prepareCalls(CALLS_AT_ONCE));
      try {
        const droppedBefore = eventSender.droppedCount;
        const deadline = clockReader()() + durationMs * 1e6;
        const calls = await Promise.all(
          busyCalls.map(({ call }) =>
            runOnNewThread(() => {
              const now = clockReader();
              let calls = 0;
              for (; now() < deadline; calls += CALLS_AT_ONCE) call();
              return calls;
            }),
          ),
        );
        await settled(() => -eventSender.size, 0, STRESS_EVENTS_TIMEOUT_MS);
        return { name, calls: calls.reduce((sum, count) => sum + count, 0), dropped: eventSender.droppedCount - droppedBefore };
      } finally {
        await unhook();
        for (const calls of busyCalls) calls.dispose?.();
      }
    },
    async memory(): Promise<MemoryUse> {
      await settled(() => -retained.size, 0);
      // Frida frees what ended threads and collected objects used only some time later.
      for (let before = Infinity, waits = 0; before - Frida.heapSize > SAME_HEAP_BYTES && waits < 20; waits++) {
        before = Frida.heapSize;
        gc!();
        await sleepMilliseconds(300);
      }
      return { ...memoryOfApp(), script: Frida.heapSize };
    },
    stressCaseNames: () => stressCases().map(({ name }) => name),
    // Checks that the app survives and no event is lost, also where frooky or Frida calls the hooked functions itself.
    async stress(index: number, { threads, durationMs }: LoadOptions): Promise<StressResult> {
      const stressCase = stressCases()[index];
      const { name, config, prepareCalls, runOnOwnThread = runOnNewThread, eventsPerCall, ownEvent, reloads, shortThreads } = stressCase;
      const { meanwhile, hooksMayWait } = stressCase;
      let recordedOwn = 0;
      sendsEvents = true;
      onEventText = (ndjson) => {
        for (const line of ndjson.split("\n")) if (line && !HOOK_STATE.test(line) && (!ownEvent || ownEvent.test(line))) recordedOwn++;
      };
      const callsAtOnce = shortThreads ? 1 : CALLS_AT_ONCE;
      const busyCalls = Array.from({ length: threads }, () => prepareCalls(callsAtOnce));
      const calmCall = prepareCalls(1);
      const callsAfterwards = prepareCalls(CALLS_AFTERWARDS);
      let unhook = await hook({ config }, hooksMayWait);
      try {
        const { eventSender } = agent as unknown as { eventSender: { droppedCount: number; size: number } };
        const droppedBefore = eventSender.droppedCount;
        const dropped = () => eventSender.droppedCount - droppedBefore;
        const deadline = clockReader()() + durationMs * 1e6;

        const busy = busyCalls.map(async ({ call }) => {
          if (shortThreads) {
            let calls = 0;
            for (const now = clockReader(); now() < deadline && calls < MAX_SHORT_THREADS / threads; calls++) await runOnOwnThread(call);
            return calls;
          }
          return runOnOwnThread(() => {
            const now = clockReader();
            let calls = 0;
            for (; now() < deadline; calls += callsAtOnce) call();
            return calls;
          });
        });
        const meanwhileCount =
          meanwhile &&
          runOnOwnThread(() => {
            let count = 0;
            for (const now = clockReader(); now() < deadline; usleep(CALM_PAUSE_US)) if (meanwhile()) count++;
            return count;
          });
        const calm = runOnOwnThread(() => {
          const now = clockReader();
          let calls = 0;
          let longestWaitNs = 0;
          for (; now() < deadline; calls++) {
            const paused = now();
            usleep(CALM_PAUSE_US);
            calmCall.call();
            longestWaitNs = Math.max(longestWaitNs, now() - paused - CALM_PAUSE_US * 1000);
          }
          return { calls, longestWaitNs };
        });

        let reloadCount = 0;
        for (const now = clockReader(); reloads && now() < deadline; reloadCount++) {
          await sleepMilliseconds(HOOKED_MS);
          await unhook();
          // Frees what the removed hooks no longer keep alive, while threads may still run through them.
          gc!();
          await sleepMilliseconds(UNHOOKED_MS);
          unhook = await hook({ config });
        }

        const { calls: calmCalls, longestWaitNs } = await calm;
        const calls = (await Promise.all(busy)).reduce((sum, count) => sum + count, calmCalls);
        await settled(() => -eventSender.size, 0);
        if (!reloads) await settled(() => recordedOwn + dropped(), calls * eventsPerCall, STRESS_EVENTS_TIMEOUT_MS);
        const result = { name, calls, eventsPerCall, recorded: recordedOwn, dropped: dropped(), longestWaitNs };

        await runOnOwnThread(() => callsAfterwards.call());
        await settled(() => recordedOwn - result.recorded, CALLS_AFTERWARDS * eventsPerCall, STRESS_EVENTS_TIMEOUT_MS);
        return {
          ...result,
          ...(reloads ? { reloads: reloadCount } : {}),
          ...(meanwhileCount ? { meanwhile: await meanwhileCount } : {}),
          callsAfterwards: CALLS_AFTERWARDS,
          recordedAfterwards: recordedOwn - result.recorded,
        };
      } finally {
        await unhook();
        onEventText = undefined;
        for (const calls of [...busyCalls, calmCall, callsAfterwards]) calls.dispose?.();
      }
    },
    // Hooks the target in a script that is unloaded while the threads of another one call it (startCalls()).
    async hookForUnload(index: number): Promise<void> {
      sendsEvents = true;
      await hook(stressCases()[index]);
    },
    prepareDetach: () => agent?.prepareDetach(),
    startCalls(index: number, threads: number): void {
      const { prepareCalls, runOnOwnThread = runOnNewThread } = stressCases()[index];
      keepsCalling = true;
      callers = Array.from({ length: threads }, () => {
        const { call } = prepareCalls(CALLS_AT_ONCE);
        return runOnOwnThread(() => {
          const now = clockReader();
          let calls = 0;
          let longestWaitNs = 0;
          for (; keepsCalling; calls += CALLS_AT_ONCE) {
            const start = now();
            call();
            longestWaitNs = Math.max(longestWaitNs, now() - start);
            // Lets stopCalls() run.
            usleep(100);
          }
          return { calls, longestWaitNs };
        });
      });
    },
    async stopCalls(index: number): Promise<{ calls: number; eventsPerCall: number; longestWaitNs: number }> {
      keepsCalling = false;
      const results = await Promise.all(callers);
      return {
        calls: results.reduce((sum, { calls }) => sum + calls, 0),
        eventsPerCall: stressCases()[index].eventsPerCall,
        longestWaitNs: Math.max(...results.map(({ longestWaitNs }) => longestWaitNs)),
      };
    },
    async run(index: number, options: Options): Promise<CaseResult> {
      const benchmarkCase = callCases()[index];
      const { name, calls, config, timesDecoding, decodes } = benchmarkCase;
      const { rounds, roundMs } = options;
      sendsEvents = false;
      lastEvent = undefined;
      const unhook = await hook(benchmarkCase);
      try {
        const count = await callsPerRound(benchmarkCase, roundMs);
        await sleepMilliseconds(150);
        const filteredBefore = config ? filteredCalls() : 0;
        recorded = 0;
        const wallNs: number[] = [];
        const callsOfRound = WARM_UP_CALLS + count;
        for (let round = 0; round < rounds; round++) {
          wallNs.push((await wallNsOf(benchmarkCase, count)) / count);
          if (config && calls === "recorded") await settled(() => recorded, callsOfRound * (round + 1));
        }
        const result: CaseResult = {
          name,
          calls,
          count: callsOfRound * rounds,
          wallNs,
          ...(config && { recorded, dropped: filteredCalls() - filteredBefore }),
          ...(timesDecoding && { decodingNs: await measureDecoding(benchmarkCase, options) }),
        };
        if (decodes) checkDecodedValues(decodes);
        return result;
      } finally {
        await unhook();
      }
    },
  };
}
