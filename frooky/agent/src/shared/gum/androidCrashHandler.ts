import { runAsHookCode } from "../hook/hookCodeGuard";
import { findLibcFunction } from "./unsafeContext";

export type NativeCrash = { type: string; address: NativePointer; backtrace: () => NativePointer[] };

// The names that Frida gives these exceptions.
const CRASH_TYPES: Record<number, string> = {
  4: "illegal-instruction", // SIGILL
  6: "abort", // SIGABRT
  7: "access-violation", // SIGBUS
  8: "arithmetic", // SIGFPE
  11: "access-violation", // SIGSEGV
};

// BIONIC_SIGNAL_DEBUGGER. Android has one handler for it and for all crashes, and an app only replaces it for the crashes.
// https://android.googlesource.com/platform/bionic/+/refs/heads/main/libc/platform/bionic/reserved_signals.h
const DEBUGGER_SIGNAL = 35;

const SIGACTION_HANDLER_OFFSET = Process.pointerSize;

export function findCrashHandler(): NativePointer | undefined {
  const sigaction = findLibcFunction("sigaction");
  if (!sigaction) return undefined;
  const current = Memory.alloc(256);
  if (new NativeFunction(sigaction, "int", ["int", "pointer", "pointer"])(DEBUGGER_SIGNAL, NULL, current) !== 0) return undefined;
  const handler = current.add(SIGACTION_HANDLER_OFFSET).readPointer();
  // 0 is SIG_DFL, and 1 is SIG_IGN.
  return handler.compare(1) > 0 ? handler : undefined;
}

type Registers = { pc: NativePointer; sp: NativePointer; fp: NativePointer; lr?: NativePointer };

// Of the thread when the signal came, from the `ucontext_t` that the kernel passes to a handler:
// https://github.com/torvalds/linux/blob/master/arch/arm64/include/uapi/asm/sigcontext.h (behind `fault_address`, aligned to 16)
// https://github.com/torvalds/linux/blob/master/arch/x86/include/uapi/asm/sigcontext.h (`gregs`)
export function registersOf(ucontext: NativePointer): Registers {
  const registerAt = (start: number) => (index: number) => ucontext.add(start + index * 8).readPointer();
  if (Process.arch === "arm64") {
    const register = registerAt(184);
    return { fp: register(29), lr: register(30), sp: register(31), pc: register(32) };
  }
  const register = registerAt(40);
  return { fp: register(10), sp: register(15), pc: register(16) };
}

// Frida only walks the stack from a context of its own. Nothing else uses this one meanwhile, as the thread is in its hook.
function backtraceFrom({ pc, sp, fp, lr }: Registers, context: CpuContext): NativePointer[] {
  const names = Process.arch === "arm64" ? { pc, sp, fp, lr } : { rip: pc, rsp: sp, rbp: fp };
  const registers = context as unknown as Record<string, NativePointer>;
  const own = Object.keys(names).map((name) => [name, registers[name]] as const);
  Object.assign(registers, names);
  try {
    return Thread.backtrace(context, Backtracer.FUZZY);
  } finally {
    for (const [name, value] of own) registers[name] = value;
  }
}

// Frida's own handler also sees the signals that ART handles itself, hundreds per garbage collection, e.g. in a memcpy() of libc.
// The handler of Android only gets those that end the app. False if there is none.
export function watchCrashes(onCrash: (crash: NativeCrash) => void, handler = findCrashHandler()): boolean {
  if (!handler || !["arm64", "x64"].includes(Process.arch)) return false;
  Interceptor.attach(handler, {
    onEnter(args) {
      const type = CRASH_TYPES[args[0].toInt32()];
      if (!type) return;
      const registers = registersOf(args[2]);
      // A hook on what the report calls, e.g. read(), would need more than what is left of the small stack.
      runAsHookCode(() => onCrash({ type, address: registers.pc, backtrace: () => backtraceFrom(registers, this.context) }));
    },
  });
  return true;
}
