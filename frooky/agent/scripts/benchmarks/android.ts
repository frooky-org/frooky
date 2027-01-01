import Java from "frida-java-bridge";
import { androidPlatform } from "../../src/android/platform";
import type { InputSettings } from "../../src/shared/input/inputSettings";
import { memoryOfAndroidApp } from "../stability/memoryOfAndroidApp";
import type { BenchmarkCase, PrepareCalls, RunOnThread, StressCase } from "./harness";
import { createBenchmarkExports, endToEndCases, onReloadsAndNewThreads, runOnNewThread } from "./harness";
import { nativeCases, nativeEndToEndCases, nativeLoadCases, nativeStressCase } from "./nativeCases";
import { javaStressCases, libcStressCases } from "./stressCases";

function nativeTarget(): [Module, NativePointer] {
  const module = Process.getModuleByName("libreceiveString.so");
  return [module, module.getExportByName("receive_cstring")];
}

function runOnMainThread<T>(fn: () => T): Promise<T> {
  return new Promise((resolve, reject) =>
    Java.scheduleOnMainThread(() => {
      try {
        resolve(fn());
      } catch (e) {
        reject(e);
      }
    }),
  );
}

function runOnWorkerThread(): RunOnThread {
  const thread = Java.retain(Java.use("android.os.HandlerThread").$new("benchmark"));
  thread.start();
  let pending: (() => void) | undefined;
  const Runner = Java.registerClass({
    name: "frooky.benchmark.WorkerThreadRunner",
    implements: [Java.use("java.lang.Runnable")],
    methods: {
      run() {
        pending!();
      },
    },
  });
  const runner = Java.retain(Runner.$new());
  const handler = Java.retain(Java.use("android.os.Handler").$new(thread.getLooper()));
  return (fn) =>
    new Promise((resolve, reject) => {
      pending = () => {
        try {
          resolve(fn());
        } catch (e) {
          reject(e);
        }
      };
      Java.vm.perform(() => handler.post(runner));
    });
}

function runOnAttachedThread<T>(fn: () => T): Promise<T> {
  return runOnNewThread(() => {
    let result: T;
    Java.vm.perform(() => (result = fn()));
    return result!;
  });
}

const CLASS = "android.graphics.Point";

const javaText = (text: string): Java.Wrapper => Java.retain(Java.use("java.lang.String").$new(text));
const shortText = () => javaText("x".repeat(16));

function listOfTexts(size: number): Java.Wrapper {
  const list = Java.retain(Java.use("java.util.ArrayList").$new());
  for (let i = 0; i < size; i++) list.add(Java.use("java.lang.String").$new(`frooky-value-${i}`));
  return list;
}

// ArrayList.indexOf() calls `object.equals(element)` for each element, here until the end, as no element is equal to it.
function indexOfElement(element: Java.Wrapper, object: Java.Wrapper = Java.use(CLASS).$new(1, 2)): PrepareCalls {
  const searched = Java.retain(object);
  return (count) => {
    const list = Java.retain(Java.use("java.util.ArrayList").$new(Java.use("java.util.Collections").nCopies(count, element)));
    return { call: () => list.indexOf(searched), dispose: () => list.$dispose() };
  };
}

const hookEquals = (settings: InputSettings = {}, declaration: object = {}) => ({
  config: { hookCollections: [{ javaClass: CLASS, hooks: [{ method: "equals", settings, ...declaration }] }] },
});

function javaCases(): BenchmarkCase[] {
  const text = shortText();
  const prepareCalls = indexOfElement(text);
  const cases: Omit<BenchmarkCase, "runOnThread">[] = [
    { name: "hook with a string of 16 characters", calls: "recorded", timesDecoding: true, prepareCalls, ...hookEquals() },
    {
      name: "hook with an ArrayList of 100 strings",
      calls: "recorded",
      timesDecoding: true,
      prepareCalls: indexOfElement(listOfTexts(100)),
      ...hookEquals(),
    },
    {
      name: "argFilter drops",
      calls: "dropped",
      prepareCalls,
      ...hookEquals({}, { params: [["java.lang.Object", { argFilter: { equals: "y" } }]] }),
    },
    { name: "callerFilter drops", calls: "dropped", prepareCalls, ...hookEquals({ callerFilter: { startsWith: "com.example." } }) },
    {
      // Both sets inherit it from AbstractSet.
      name: "inherited method of another class drops",
      calls: "dropped",
      prepareCalls: indexOfElement(text, Java.use("java.util.HashSet").$new()),
      config: { hookCollections: [{ javaClass: "java.util.TreeSet", hooks: ["equals"] }] },
    },
  ];
  return cases.map((benchmarkCase) => ({ ...benchmarkCase, name: `java: ${benchmarkCase.name}`, runOnThread: runOnMainThread }));
}

const javaStressCase = (): StressCase => ({
  name: "java: hook, javaStackTrace",
  prepareCalls: indexOfElement(shortText()),
  runOnOwnThread: runOnAttachedThread,
  eventsPerCall: 1,
  ...hookEquals({ javaStackTrace: true }),
});

const BENCHMARK_CLASS = "org.owasp.mastestapp.Benchmark";

function javaEndToEndCases(runOnThread: RunOnThread): BenchmarkCase[] {
  const benchmark = Java.use(BENCHMARK_CLASS);
  const intent = Java.retain(Java.use("android.content.Intent").$new("android.intent.action.VIEW"));
  const buffer = Java.array("byte", Array(16).fill(1));
  // Initializes the class, which loads its library.
  benchmark.callReceive(42, intent, buffer, 0);
  const number = (settings: object = {}) => ["int", "number", settings];
  const others = [
    ["android.content.Intent", "intent"],
    ["byte[]", "buffer", { direction: "inout" }],
  ];
  // Every call matches.
  const argFilter = { min: 0 };
  return endToEndCases(
    "java",
    {
      prepareCalls: (count) => ({ call: () => benchmark.callReceive(42, intent, buffer, count) }),
      runOnThread,
      attach() {
        benchmark.receive.implementation = (...args: unknown[]) => benchmark.receive(...args);
        return () => (benchmark.receive.implementation = null);
      },
    },
    (settings, declaration) => ({ hookCollections: [{ javaClass: BENCHMARK_CLASS, hooks: [{ method: "receive", settings, ...declaration }] }] }),
    [
      { name: "simple hook", decodes: { params: [], returns: false } },
      { name: "simple decoder", decodes: { params: [0], returns: false } },
      { name: "complex decoder", decodes: { params: [0, 1], returns: false } },
      { name: "return value", decodes: { params: [0, 1], returns: true } },
      { name: "inout", declaration: { params: [number(), ...others] }, decodes: { params: [0, 1, 2], returns: true } },
      { name: "javaStackTrace", settings: { javaStackTrace: true } },
      { name: "argFilter", declaration: { params: [number({ argFilter }), ...others] } },
      { name: "callerFilter", settings: { callerFilter: { equals: `${BENCHMARK_CLASS}.callReceive` } } },
      { name: "set", declaration: { params: [number({ argFilter, set: 43 }), ...others] } },
    ],
  );
}

// More than a stack trace reads.
const DEPTH = 24;

function nativeEndToEndCasesOfApp(runOnThread: RunOnThread): BenchmarkCase[] {
  const module = Process.getModuleByName("libbenchmark.so");
  // Android's runtime uses signals itself, e.g. to pause a thread for the garbage collector, and Frida would take them for crashes.
  const callRequest = new NativeFunction(module.getExportByName("call_receive_request"), "int", ["int", "int", "pointer", "pointer", "int"], {
    exceptions: "propagate",
  });
  return nativeEndToEndCases({
    address: module.getExportByName("receive_request"),
    caller: module.name,
    prepareCalls: (number, address, buffer) => (count) => ({ call: () => callRequest(DEPTH, number, address, buffer, count) }),
    runOnThread,
    hasJavaStack: true,
  });
}

// Only Java.perform() finds the classes of the app.
function inJava<T>(create: () => T[]): T[] {
  let cases: T[] = [];
  Java.perform(() => (cases = create()));
  return cases;
}

rpc.exports = createBenchmarkExports(androidPlatform, memoryOfAndroidApp, {
  calls: () => [
    ...nativeCases(...nativeTarget()),
    ...inJava(() => {
      const runOnThread = runOnWorkerThread();
      return [...javaEndToEndCases(runOnThread), ...nativeEndToEndCasesOfApp(runOnThread), ...javaCases()];
    }),
  ],
  loads: () => nativeLoadCases(...nativeTarget()),
  stress: () => [
    ...onReloadsAndNewThreads(nativeStressCase(...nativeTarget())),
    ...inJava(() => [...onReloadsAndNewThreads(javaStressCase()), ...javaStressCases(runOnAttachedThread)]),
    ...libcStressCases(),
  ],
});
