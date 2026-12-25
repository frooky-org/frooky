import { DEFAULT_HOOK_SETTINGS } from "../shared/defaultValues";
import type { HookSettings } from "../shared/frookySettings";
import type { HookStackTrace } from "../shared/platformStackTrace";
import { IosStackTrace } from "./iosStackTrace";
import { cModuleUnavailableReason } from "../shared/gum/cModule";
import { sleepMilliseconds } from "../shared/utils";

const canCompileCModule = cModuleUnavailableReason() === undefined;
const itWithCModule = canCompileCModule ? it : it.skip;

// A new hook only takes effect once no thread runs a JavaScript callback, so call until it fires.
async function untilHooked(call: () => void, fired: () => boolean): Promise<void> {
  while (!fired()) {
    call();
    await sleepMilliseconds(5);
  }
}

// kept alive for the whole file: the Interceptor may still touch a function after detach()
const cm = canCompileCModule ? new CModule("int identity (int n) { return n; }") : null!;
const tracing: HookSettings = { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true, maxStackFrames: 3 };

// the stack traces IosStackTrace builds in one hook on identity(), called from this agent: in a safe call, and as if it
// were in each unsafe context that leaves the native frames of an iOS app intact
async function stackTracesInHook(settings: HookSettings): Promise<HookStackTrace[]> {
  let stackTraces: HookStackTrace[] | undefined;
  const listener = Interceptor.attach(cm.identity, {
    onEnter() {
      const ctx = this.context;
      stackTraces ??= [undefined, "before-ready" as const, "linker-busy" as const].map((unsafeContext) =>
        IosStackTrace.build(settings, { ctx, unsafeContext, isJavaHook: false }),
      );
    },
  });
  try {
    const identity = new NativeFunction(cm.identity, "int", ["int"]);
    let i = 0;
    await untilHooked(
      () => identity(i++),
      () => stackTraces !== undefined,
    );
  } finally {
    listener.detach();
  }
  expect(stackTraces).toBeDefined();
  return stackTraces!;
}

describe("IosStackTrace", () => {
  // one hook for the whole file: attaching to the same function again after a detach can take a long time to be committed.
  // iOS has no linker lock a stack walk waits for, and no Java frames that wait for targetReady.
  itWithCModule(
    "builds native frames only, at most maxStackFrames, formatted as 'symbol (module:address)', also before-ready and linker-busy",
    async () => {
      const [stackTrace, ...unsafe] = await stackTracesInHook(tracing);

      expect(stackTrace.javaStackTrace).toEqual([]);
      expect(stackTrace.nativeStackTrace.length).toBeGreaterThan(0);
      expect(stackTrace.nativeStackTrace.length).toBeLessThanOrEqual(3);
      for (const frame of stackTrace.nativeStackTrace) expect(frame).toMatch(/ \(.*:0x[0-9a-f]+\)$/);
      expect(stackTrace.skipped).toBeUndefined();
      expect(unsafe).toEqual([stackTrace, stackTrace]);
      // The first DebugSymbol.fromAddress() call on iOS Simulator indexes the dyld shared cache via CoreSymbolication.
    },
    120_000,
  );

  it("builds no frames without nativeStackTrace, a context or a frame limit", () => {
    const ctx = {} as CpuContext;
    const empty = { javaStackTrace: [], nativeStackTrace: [] };

    expect(IosStackTrace.build({ ...tracing, nativeStackTrace: false }, { ctx, isJavaHook: false })).toEqual(empty);
    expect(IosStackTrace.build(tracing, { isJavaHook: false })).toEqual(empty);
    expect(IosStackTrace.build({ ...tracing, maxStackFrames: 0 }, { ctx, isJavaHook: false })).toEqual(empty);
  });

  it("skips the frames on a signal stack or with little stack left, which symbolizing could overflow", () => {
    const ctx = {} as CpuContext;

    for (const unsafeContext of ["signal-stack", "low-stack"] as const) {
      expect(IosStackTrace.build(tracing, { ctx, unsafeContext, isJavaHook: false })).toEqual({
        javaStackTrace: [],
        nativeStackTrace: [],
        skipped: unsafeContext,
      });
    }
  });
});
