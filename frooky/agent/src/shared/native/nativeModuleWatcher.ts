import { moduleRegistry } from "../gum/moduleRegistry";
import { logger } from "../logger";

// Runs callbacks inside the linker before the constructors of a module. Frida activates the hooks that they install when the
// thread leaves JavaScript, i.e. before it goes on in the linker.
export class NativeModuleWatcher {
  private readonly moduleWaiters = new Map<string, ((module: Module) => void)[]>();
  private readonly matchWatchers = new Set<{ matches: (module: Module) => boolean; onLoaded: (module: Module) => void }>();
  private stopObserving?: () => void;

  whenLoaded<T>(moduleName: string, onLoaded: (module: Module) => T): { loaded: Promise<T>; cancel: () => void } {
    logger.debug(`Waiting for native module ${moduleName} to load.`);
    let waiter: (module: Module) => void = () => {};
    const loaded = new Promise<T>((resolve, reject) => {
      waiter = (module: Module) => {
        logger.debug(`Module '${moduleName}' loaded.`);
        try {
          resolve(onLoaded(module));
        } catch (e) {
          reject(e);
        }
      };
    });
    this.moduleWaiters.set(moduleName, [...(this.moduleWaiters.get(moduleName) ?? []), waiter]);
    this.observeModules();
    const cancel = () => {
      const waiters = this.moduleWaiters.get(moduleName)?.filter((other) => other !== waiter);
      if (!waiters) return;
      logger.debug(`Stopped waiting for native module ${moduleName}.`);
      if (waiters.length > 0) this.moduleWaiters.set(moduleName, waiters);
      else this.moduleWaiters.delete(moduleName);
      this.stopIfIdle();
    };
    return { loaded, cancel };
  }

  whenEachLoaded(matches: (module: Module) => boolean, onLoaded: (module: Module) => void): () => void {
    const watcher = { matches, onLoaded };
    this.matchWatchers.add(watcher);
    this.observeModules();
    return () => {
      this.matchWatchers.delete(watcher);
      this.stopIfIdle();
    };
  }

  private observeModules(): void {
    this.stopObserving ??= moduleRegistry.onLoadSync((module) => this.handleLoaded(module), "hooks");
  }

  private stopIfIdle(): void {
    if (this.moduleWaiters.size > 0 || this.matchWatchers.size > 0) return;
    this.stopObserving?.();
    this.stopObserving = undefined;
  }

  private handleLoaded(module: Module): void {
    const byName = this.moduleWaiters.get(module.name);
    const byPath = module.path !== module.name ? this.moduleWaiters.get(module.path) : undefined;
    if (byName) this.moduleWaiters.delete(module.name);
    if (byPath) this.moduleWaiters.delete(module.path);
    let waiters = byName && byPath ? [...byName, ...byPath] : (byName ?? byPath);
    for (const watcher of this.matchWatchers) {
      if (watcher.matches(module)) waiters = waiters ? [...waiters, watcher.onLoaded] : [watcher.onLoaded];
    }
    if (!waiters || waiters.length === 0) return;
    try {
      for (const waiter of waiters) waiter(module);
    } finally {
      this.stopIfIdle();
    }
  }
}
