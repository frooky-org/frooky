import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../defaultValues";
import type { AgentContext } from "../hook/agentContext";
import { normalizeInputReturn } from "../input/inputDecodableTypes";
import { logger } from "../logger";
import type { NativeHook } from "../native/hook/nativeHook";
import type { NativeHookEvent } from "../native/hook/nativeHookEvent";
import { NativeHookManager } from "../native/hook/nativeHookManager";
import { CURRENT_PLATFORM } from "../platform";
import { sleepMilliseconds } from "../utils";
import { letExceptionsPassHooks } from "./interceptorWorkarounds";

const libcpp = (name: string): NativePointer => Process.getModuleByName("libc++.so").getExportByName(name);
const itOnAndroid = CURRENT_PLATFORM === "android" ? it : it.skip;

describe("letExceptionsPassHooks()", () => {
  it("knows how this version of Frida keeps the calls of hooked functions", () => {
    const warnSpy = spyOn(logger, "warn");
    try {
      letExceptionsPassHooks();
      expect(warnSpy.mock.calls).toEqual([]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  itOnAndroid("lets a C++ exception leave a hooked function, whose event has it", async () => {
    const throwBadAlloc = libcpp("_ZSt17__throw_bad_allocv");
    // Calls std::istream::peek(), which catches what the buffer of its stream throws.
    const catchBadAlloc = (): void => {
      const cin = libcpp("_ZNSt3__13cinE");
      const ios = cin.add(Number(cin.readPointer().sub(24).readS64()));
      const [state, buffer] = [ios.add(32), ios.add(40)];
      const functions = Memory.alloc(32 * 8);
      for (let i = 0; i < 32; i++) functions.add(i * 8).writePointer(throwBadAlloc);
      const throwingBuffer = Memory.alloc(128).writePointer(functions);
      const ownBuffer = buffer.readPointer();
      const peek = new NativeFunction(libcpp("_ZNSt3__113basic_istreamIcNS_11char_traitsIcEEE4peekEv"), "int", ["pointer"]);
      try {
        buffer.writePointer(throwingBuffer);
        peek(cin);
      } finally {
        buffer.writePointer(ownBuffer);
        state.writeU32(0);
      }
    };
    const events: NativeHookEvent[] = [];
    const agent = { targetReady: Promise.resolve(), addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
    const manager = new NativeHookManager({ build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) }, agent, undefined, letExceptionsPassHooks);
    const [resolution] = await manager.resolveHooks([
      {
        module: "libc++.so",
        symbol: "_ZSt17__throw_bad_allocv",
        returns: normalizeInputReturn("pointer"),
        hookSettings: DEFAULT_HOOK_SETTINGS,
        decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
      },
    ]);
    const hooks = (await resolution) as NativeHook[];
    // Several modules of Android have a libc++.so of their own.
    expect(hooks.length).toBeGreaterThan(0);
    expect(manager.registerHooks(hooks)).toBe(hooks.length);
    try {
      await sleepMilliseconds(100);
      catchBadAlloc();
      for (let i = 0; i < 100 && events.length === 0; i++) await sleepMilliseconds(5);
    } finally {
      manager.unregisterHooks(hooks);
    }

    expect(events.map(({ exception, returnValue }) => [exception, returnValue])).toEqual([
      [{ type: "std::bad_alloc", value: "std::bad_alloc" }, undefined],
    ]);
  });
});
