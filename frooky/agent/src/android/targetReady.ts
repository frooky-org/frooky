import Java from "frida-java-bridge";
import type { HoldBackContext } from "../shared/hook/agentContext";
import { setTimeoutOnJsThread } from "../shared/jsThread";
import { logger } from "../shared/logger";
import type { Readiness } from "../shared/platform";
import type { JavaHookManager } from "./java/hook/javaHookManager";

// Bionic sem_t and struct timespec are 16 bytes each.
const SEM_SIZE = 16;
const TIMESPEC_SIZE = 16;

// Blocks app threads on a semaphore, releasing the JS lock so other threads can run agent code.
export class Gate {
  private opened = false;
  private readonly sem = Memory.alloc(SEM_SIZE);
  private readonly semTimedWait: NativeFunction<number, [NativePointer, NativePointer]>;
  private readonly semPost: NativeFunction<number, [NativePointer]>;

  constructor() {
    const libc = Process.getModuleByName("libc.so");
    new NativeFunction(libc.getExportByName("sem_init"), "int", ["pointer", "int", "uint"])(this.sem, 0, 0);
    this.semTimedWait = new NativeFunction(libc.getExportByName("sem_timedwait"), "int", ["pointer", "pointer"]);
    this.semPost = new NativeFunction(libc.getExportByName("sem_post"), "int", ["pointer"]);
  }

  get isOpen(): boolean {
    return this.opened;
  }

  open(): void {
    this.opened = true;
    this.semPost(this.sem);
  }

  // Returns whether the gate is open. The thread itself watches the time, as a timer doesn't fire while the JS thread is
  // busy installing hooks.
  wait(deadline: number): boolean {
    if (this.opened) return true;
    const until = Memory.alloc(TIMESPEC_SIZE);
    until
      .writeS64(Math.floor(deadline / 1000))
      .add(8)
      .writeS64(Math.floor(deadline % 1000) * 1_000_000);
    // sem_timedwait() can return early on EINTR.
    while (!this.opened && Date.now() < deadline) this.semTimedWait(this.sem, until);
    // Wake the next waiting thread.
    if (this.opened) this.semPost(this.sem);
    return this.opened;
  }
}

// Android ends an app that takes longer than 15 s to start.
const HOLD_BACK_TIMEOUT_MS = 10_000;

export function holdBackUntil(
  hookManager: JavaHookManager,
  overloads: Java.Method[],
  methodName: string,
  handled: Promise<void>,
  timeoutMs = HOLD_BACK_TIMEOUT_MS,
): void {
  const gate = new Gate();
  const removals: (() => void)[] = [];
  const unhook = () => {
    for (const remove of removals.splice(0)) remove();
  };
  // Unhook before opening the gate so released threads don't race with unhooking; waiting threads keep the
  // replacement alive via RetiredReplacements.
  const open = () => {
    if (gate.isOpen) return;
    try {
      unhook();
    } finally {
      gate.open();
    }
  };
  let deadline: number | undefined;
  const wait = () => {
    deadline ??= Date.now() + timeoutMs;
    if (gate.wait(deadline)) return;
    gate.open();
    logger.warn(
      `Not all hooks are installed ${timeoutMs / 1000} s after targetReady. The app goes on, and the other hooks follow: calls while the app starts can be missing`,
    );
    setTimeoutOnJsThread(unhook, 0);
  };
  try {
    for (const overload of overloads) removals.push(hookManager.holdBack(overload, methodName, wait));
  } finally {
    void handled.finally(open).catch((e) => logger.error(`Error while installing the hooks that waited for targetReady: ${e}`));
  }
}

// Resolves when Java.perform() runs its callback: immediately on attach, or on the first
// ActivityThread.getPackageInfo() call during spawn.
export class TargetReady implements Readiness {
  readonly promise: Promise<void>;
  private ready = false;

  constructor() {
    this.promise = new Promise((resolve) =>
      Java.perform(() => {
        this.ready = true;
        resolve();
      }),
    );
  }

  get isReady(): boolean {
    return this.ready;
  }

  holdBack(agent: HoldBackContext): void {
    const hookManager = agent.hookManager("java") as JavaHookManager | undefined;
    if (hookManager) this.holdBackApp(hookManager, agent.whenTargetReadyHandled());
  }

  // Pause the main thread before LoadedApk.makeApplication() so the Application class does not load while
  // targetReady hooks are still being installed.
  holdBackApp(hookManager: JavaHookManager, handled: Promise<void>): void {
    if (this.ready) return;
    try {
      const loadedApk = Java.use("android.app.LoadedApk");
      // Android 13+ calls makeApplicationInner() from handleBindApplication().
      const methodName = "makeApplicationInner" in loadedApk ? "makeApplicationInner" : "makeApplication";
      holdBackUntil(hookManager, loadedApk[methodName].overloads, methodName, handled);
    } catch (e) {
      logger.warn(`The app's main thread isn't held back at targetReady, hooks on code that runs right after can miss calls: ${e}`);
    }
  }
}
