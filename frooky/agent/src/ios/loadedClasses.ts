import { moduleRegistry } from "../shared/gum/moduleRegistry";
import { setTimeoutOnJsThread } from "../shared/jsThread";
import { logger } from "../shared/logger";

export type ClassListener = (addedModules: readonly Module[]) => void;

// The Objective-C runtime registers the classes of a module between the module observer and the module's first code, on the
// loading thread, and tells nobody whom it would let look them up.
const CHECK_MS = 1;
// Then the modules that bring no class of Objective-C are looked at too, as a Swift type can be in them.
const SETTLE_MS = 50;
const SLOW_CHECK_MS = 10;
const GIVE_UP_MS = 2000;
// How long the thread that loads a bundle waits for a lookup that is running on another thread.
const MAX_WAIT_MS = 100;

const DELIVER_IMMEDIATELY = 4;

type AddedModule = { module: Module; settled: boolean };

const libraryFunction = (name: string, returnType: NativeFunctionReturnType, argTypes: NativeFunctionArgumentType[]) =>
  new NativeFunction(Module.getGlobalExportByName(name), returnType, argTypes) as NativeFunction<any, any[]>;

let copyClassNames: NativeFunction<any, any[]> | undefined;
let free: NativeFunction<any, any[]> | undefined;

// NULL until the runtime has registered the module, also if it has no classes. Not objc_copyImageNames() or
// objc_copyClassNamesForImage(), which look up the path of every loaded image: up to 54 ms per call in the Simulator.
function areClassesRegistered({ base }: Module): boolean {
  copyClassNames ??= libraryFunction("objc_copyClassNamesForImageHeader", "pointer", ["pointer", "pointer"]);
  free ??= libraryFunction("free", "void", ["pointer"]);
  const names: NativePointer = copyClassNames(base, NULL);
  if (names.isNull()) return false;
  free(names);
  return true;
}

// Tells its listeners about new modules once their classes are registered.
export class LoadedClasses {
  private readonly listeners = new Set<ClassListener>();
  private added: AddedModule[] = [];
  private lastLoad = 0;
  private nextCheck = Infinity;
  private readonly busyThreads = new Set<ThreadId>();
  private stopWatching?: () => void;

  constructor(
    private readonly registry = moduleRegistry,
    private readonly isRegistered = areClassesRegistered,
  ) {}

  onLoaded(listener: ClassListener): () => void {
    this.listeners.add(listener);
    this.stopWatching ??= this.watch();
    return () => this.listeners.delete(listener);
  }

  // Before the agent unloads, as iOS would call the freed callback with the next bundle.
  stop(): void {
    this.stopWatching?.();
    this.stopWatching = undefined;
    this.listeners.clear();
    this.added = [];
  }

  private watch(): () => void {
    const stops = [
      this.registry.onLoadSync((module) => {
        if (this.listeners.size === 0) return;
        this.added.push({ module, settled: false });
        this.lastLoad = Date.now();
        this.scheduleCheck(CHECK_MS);
      }),
      this.registry.onUnloadSync((module) => {
        this.added = this.added.filter((other) => !other.module.base.equals(module.base));
      }),
      observeBundleLoads(() => this.lookUpOnLoadingThread()),
    ];
    return () => {
      for (const stop of stops) stop();
    };
  }

  private scheduleCheck(delayMs: number): void {
    const at = Date.now() + delayMs;
    if (at >= this.nextCheck) return;
    this.nextCheck = at;
    setTimeoutOnJsThread(() => {
      this.nextCheck = Infinity;
      this.check();
    }, delayMs);
  }

  private check(): void {
    this.lookUp(this.takeRegistered());
    const quietMs = Date.now() - this.lastLoad;
    if (quietMs >= SETTLE_MS) {
      const unsettled = this.added.filter(({ settled }) => !settled);
      for (const added of unsettled) added.settled = true;
      this.lookUp(unsettled);
    }
    if (quietMs >= GIVE_UP_MS) this.added = [];
    if (this.added.length > 0) this.scheduleCheck(quietMs < SETTLE_MS ? CHECK_MS : SLOW_CHECK_MS);
  }

  // The app goes on with the bundle right after this, so the hooks are installed here, and not on the JS thread.
  private lookUpOnLoadingThread(): void {
    const tid = Process.getCurrentThreadId();
    const deadline = Date.now() + MAX_WAIT_MS;
    while ([...this.busyThreads].some((other) => other !== tid) && Date.now() < deadline) Thread.sleep(0.0005);
    this.lookUp(this.takeRegistered());
  }

  private takeRegistered(): AddedModule[] {
    // The calls release the JS lock, so another thread can take some of them meanwhile.
    const registered = this.added.filter(({ module }) => this.isRegistered(module)).filter((added) => this.added.includes(added));
    this.added = this.added.filter((added) => !registered.includes(added));
    return registered;
  }

  private lookUp(added: readonly AddedModule[]): void {
    if (added.length === 0) return;
    const modules = added.map(({ module }) => module);
    const tid = Process.getCurrentThreadId();
    const isNested = this.busyThreads.has(tid);
    this.busyThreads.add(tid);
    try {
      for (const listener of [...this.listeners]) {
        try {
          listener(modules);
        } catch (e) {
          logger.error(`Failed to look up classes after a module loaded: ${e}`);
        }
      }
    } finally {
      if (!isNested) this.busyThreads.delete(tid);
    }
  }
}

// NSBundle posts it on the thread that loads the bundle, with its classes registered, before the app goes on.
function observeBundleLoads(onLoad: () => void): () => void {
  const center = libraryFunction("CFNotificationCenterGetLocalCenter", "pointer", [])();
  const name = libraryFunction("CFStringCreateWithCString", "pointer", ["pointer", "pointer", "uint32"])(
    NULL,
    Memory.allocUtf8String("NSBundleDidLoadNotification"),
    0x08000100,
  );
  const callback = new NativeCallback(onLoad, "void", ["pointer", "pointer", "pointer", "pointer", "pointer"]);
  const observer = Memory.alloc(Process.pointerSize);
  libraryFunction("CFNotificationCenterAddObserver", "void", ["pointer", "pointer", "pointer", "pointer", "pointer", "long"])(
    center,
    observer,
    callback,
    name,
    NULL,
    DELIVER_IMMEDIATELY,
  );
  return () => {
    libraryFunction("CFNotificationCenterRemoveEveryObserver", "void", ["pointer", "pointer"])(center, observer);
    libraryFunction("CFRelease", "void", ["pointer"])(name);
    retired.push(callback);
  };
}

// A notification that another thread is delivering can still call it.
const retired: NativePointer[] = [];

export const loadedClasses = new LoadedClasses();
