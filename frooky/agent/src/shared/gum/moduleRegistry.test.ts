import { ModuleRegistry, moduleRegistry } from "./moduleRegistry";

const LIBC = Process.getModuleByAddress(Module.getGlobalExportByName("atoi")).name;

function fakeModule(name: string, baseAddress: number, size = 0x1000): Module {
  return {
    name,
    path: `/lib/${name}`,
    base: ptr(baseAddress),
    size,
  } as unknown as Module;
}

function createHarness(initialModules: Module[] = []) {
  let callbacks: ModuleObserverCallbacks | undefined;
  let attachCalls = 0;
  const registry = new ModuleRegistry((cb) => {
    attachCalls++;
    callbacks = cb;
    for (const mod of initialModules) cb.onAdded?.(mod);
    return { detach() {} };
  });
  return {
    registry,
    get attachCalls() {
      return attachCalls;
    },
    emitAdded: (mod: Module) => callbacks!.onAdded!(mod),
    emitRemoved: (mod: Module) => callbacks!.onRemoved!(mod),
  };
}

describe("ModuleRegistry", () => {
  it("attaches once, seeds loaded modules, and does not replay them to listeners", () => {
    const preloaded = fakeModule("libpreloaded.so", 0x10000);
    const harness = createHarness([preloaded]);
    const seenSync: string[] = [];

    const stopSync = harness.registry.onLoadSync((m) => seenSync.push(m.name));
    try {
      expect([...harness.registry.modules()].map((m) => m.name)).toEqual(["libpreloaded.so"]);
      expect(harness.attachCalls).toBe(1);
      expect(seenSync).toEqual([]);
    } finally {
      stopSync();
    }
  });

  it("dispatches loads in fixed order: loaded map -> ranges -> hooks", () => {
    const harness = createHarness();
    const order: string[] = [];
    const late = fakeModule("liblate.so", 0x20000);

    // Register hooks before ranges to verify phase ordering does not depend on registration order.
    const stopHooks = harness.registry.onLoadSync((mod) => {
      const names = [...harness.registry.modules()].map((m) => m.name);
      order.push(`hooks:${mod.name}:inMap=${names.includes(mod.name)}`);
    }, "hooks");
    const stopRanges = harness.registry.onLoadSync((mod) => {
      const names = [...harness.registry.modules()].map((m) => m.name);
      order.push(`ranges:${mod.name}:inMap=${names.includes(mod.name)}`);
    }, "ranges");

    try {
      harness.emitAdded(late);
      expect(order).toEqual(["ranges:liblate.so:inMap=true", "hooks:liblate.so:inMap=true"]);
    } finally {
      stopHooks();
      stopRanges();
    }
  });

  it("updates loaded modules and notifies onUnloadSync when a module unloads", () => {
    const first = fakeModule("libfirst.so", 0x30000);
    const ephemeral = fakeModule("libephemeral.so", 0x40000);
    const harness = createHarness([first]);
    const unloaded: string[] = [];

    const stopUnload = harness.registry.onUnloadSync((mod) => {
      const names = [...harness.registry.modules()].map((m) => m.name);
      unloaded.push(`${mod.name}:inMap=${names.includes(mod.name)}`);
    });

    try {
      harness.emitAdded(ephemeral);
      harness.emitRemoved(ephemeral);
      harness.emitRemoved(first);

      expect([...harness.registry.modules()]).toEqual([]);
      expect(unloaded).toEqual(["libephemeral.so:inMap=false", "libfirst.so:inMap=false"]);
    } finally {
      stopUnload();
    }
  });

  it("looks up live process modules by address", () => {
    const libc = Process.getModuleByName(LIBC);
    expect(moduleRegistry.findByAddress(libc.base)?.path).toBe(libc.path);
    expect(moduleRegistry.moduleMap().has(libc.base)).toBe(true);
    expect(moduleRegistry.findByAddress(ptr(0))).toBeNull();
  });
});
