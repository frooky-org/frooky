import { logger } from "../logger";

export type SyncLoadPhase = "ranges" | "hooks";
export type SyncModuleListener = (module: Module) => void;

function runSync(listeners: readonly SyncModuleListener[], module: Module): void {
  for (let i = 0; i < listeners.length; i++) {
    try {
      listeners[i](module);
    } catch (e) {
      logger.error(`Module observer callback failed for ${module.name}: ${e}`);
    }
  }
}

// On Darwin, the first NativeCallback of a process makes libffi load libffi-trampolines.dylib under its lock. An observer
// would be called there, after which Frida runs pending promise jobs: one that creates a NativeCallback deadlocks the app.
function loadLibffiTrampolines(): void {
  if (Process.platform === "darwin") new NativeCallback(() => {}, "void", []);
}

// Tracks loaded modules via one observer; watchLinker() stays separate because it tracks the Android linker lock, not loads.
export class ModuleRegistry {
  private readonly loaded = new Map<string, Module>();
  private map?: ModuleMap;
  private mapDirty = false;
  private observer?: ModuleObserver;
  private readonly syncListeners = {
    ranges: [] as readonly SyncModuleListener[],
    hooks: [] as readonly SyncModuleListener[],
    unload: [] as readonly SyncModuleListener[],
  };

  constructor(
    private readonly attach: (callbacks: ModuleObserverCallbacks) => ModuleObserver = (callbacks) => Process.attachModuleObserver(callbacks),
  ) {}

  ensureObserved(): void {
    if (this.observer) return;
    loadLibffiTrampolines();
    let initial = true;
    // Attached once and kept: re-attaching replays onAdded() for all loaded modules.
    this.observer = this.attach({
      // Runs on the loading thread inside the linker before module constructors.
      onAdded: (module) => {
        this.loaded.set(module.base.toString(), module);
        this.mapDirty = true;
        if (initial) return;
        runSync(this.syncListeners.ranges, module);
        runSync(this.syncListeners.hooks, module);
      },
      onRemoved: (module) => {
        this.loaded.delete(module.base.toString());
        this.mapDirty = true;
        runSync(this.syncListeners.unload, module);
      },
    });
    initial = false;
  }

  modules(): IterableIterator<Module> {
    this.ensureObserved();
    return this.loaded.values();
  }

  moduleMap(): ModuleMap {
    this.ensureObserved();
    if (!this.map) {
      this.map = new ModuleMap();
      this.mapDirty = false;
    } else if (this.mapDirty) {
      this.map.update();
      this.mapDirty = false;
    }
    return this.map;
  }

  findByAddress(address: NativePointer): Module | null {
    return this.moduleMap().find(address);
  }

  onLoadSync(callback: SyncModuleListener, phase: SyncLoadPhase = "hooks"): () => void {
    return this.subscribeSync(phase, callback);
  }

  onUnloadSync(callback: SyncModuleListener): () => void {
    return this.subscribeSync("unload", callback);
  }

  private subscribeSync(slot: keyof typeof this.syncListeners, callback: SyncModuleListener): () => void {
    this.ensureObserved();
    const list = this.syncListeners[slot];
    if (!list.includes(callback)) this.syncListeners[slot] = [...list, callback];
    return () => {
      this.syncListeners[slot] = this.syncListeners[slot].filter((other) => other !== callback);
    };
  }
}

export const moduleRegistry = new ModuleRegistry();
