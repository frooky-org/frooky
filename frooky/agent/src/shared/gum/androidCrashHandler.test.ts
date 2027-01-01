import { CURRENT_PLATFORM } from "../platform";
import type { NativeCrash } from "./androidCrashHandler";
import { findCrashHandler, registersOf, watchCrashes } from "./androidCrashHandler";
import { compileCModule } from "./cModule";
import { stackBounds } from "./unsafeContext";

const itOnAndroid = CURRENT_PLATFORM === "android" ? it : it.skip;

// Passes a call on as if it was for another signal. Module level: its code must outlive the hook on it.
const cm =
  CURRENT_PLATFORM === "android"
    ? compileCModule(`
  int signals[] = { 35, 11 };
  __attribute__ ((noinline)) void handler (int signal, void * info, void * ucontext) { __asm__ volatile (""); }
  void on_signal (int signal, void * info, void * ucontext) { for (int i = 0; i < 2; i++) handler (signals[i], info, ucontext); }
`)
    : null!;

describe("the crash handler of Android", () => {
  itOnAndroid("is the one of the linker, which writes the crash reports", () => {
    expect(Process.findModuleByAddress(findCrashHandler()!)?.name).toBe("linker64");
  });

  // Calls `handler` as the kernel does, with the registers of this thread.
  function raiseWith(handler: NativePointer): void {
    const libc = Process.getModuleByName("libc.so");
    const [SIGUSR2, SA_SIGINFO] = [12, 4];
    const [action, previous] = [Memory.alloc(256), Memory.alloc(256)];
    action.writeInt(SA_SIGINFO).add(Process.pointerSize).writePointer(handler);
    const sigaction = new NativeFunction(libc.getExportByName("sigaction"), "int", ["int", "pointer", "pointer"]);
    sigaction(SIGUSR2, action, previous);
    try {
      new NativeFunction(libc.getExportByName("raise"), "int", ["int"])(SIGUSR2);
    } finally {
      sigaction(SIGUSR2, previous, NULL);
    }
  }

  const moduleOf = (address: NativePointer) => Process.findModuleByAddress(address)?.name;

  itOnAndroid("gets the registers of the thread in its third argument", () => {
    let registers: ReturnType<typeof registersOf>;
    raiseWith(new NativeCallback((_signal, _info, ucontext) => void (registers = registersOf(ucontext)), "void", ["int", "pointer", "pointer"]));

    const { low, high } = stackBounds()!;
    expect(moduleOf(registers!.pc)).toBe("libc.so");
    expect(registers!.sp.compare(low) >= 0 && registers!.sp.compare(high) < 0).toBe(true);
  });

  itOnAndroid("says what crashed and where, and ignores the signal of the debugger", () => {
    const crashes: NativeCrash[] = [];
    const frames: NativePointer[] = [];
    expect(
      watchCrashes((crash) => {
        crashes.push(crash);
        frames.push(...crash.backtrace());
      }, cm.handler),
    ).toBe(true);
    Interceptor.flush();

    raiseWith(cm.on_signal);

    expect(crashes.map(({ type, address }) => [type, moduleOf(address)])).toEqual([["access-violation", "libc.so"]]);
    expect(frames.length).toBeGreaterThan(0);
  });
});
