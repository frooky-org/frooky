import ObjC from "frida-objc-bridge";
import type { ModuleRegistry, SyncModuleListener } from "../shared/gum/moduleRegistry";
import { logger } from "../shared/logger";
import { sleepMilliseconds } from "../shared/utils";
import { LoadedClasses } from "./loadedClasses";

function fakeModule(name: string, base: number): Module {
  return { name, path: `/${name}`, base: ptr(base), size: 0x1000 } as unknown as Module;
}

// `register()` registers the classes of a module.
function createHarness() {
  const load: SyncModuleListener[] = [];
  const unload: SyncModuleListener[] = [];
  const registered = new Set<string>();
  const registry = {
    onLoadSync: (listener: SyncModuleListener) => (load.push(listener), () => load.splice(load.indexOf(listener), 1)),
    onUnloadSync: (listener: SyncModuleListener) => (unload.push(listener), () => unload.splice(unload.indexOf(listener), 1)),
  } as unknown as ModuleRegistry;
  const classes = new LoadedClasses(registry, ({ name }) => registered.has(name));
  const seen: string[] = [];
  classes.onLoaded((modules) => seen.push(modules.map(({ name }) => name).join()));
  return {
    register: (...names: string[]) => names.forEach((name) => registered.add(name)),
    classes,
    seen,
    listeners: load,
    add: (module: Module) => load.forEach((listener) => listener(module)),
    remove: (module: Module) => unload.forEach((listener) => listener(module)),
  };
}

describe("LoadedClasses", () => {
  it("tells about the modules of a load as soon as their classes are registered, once", async () => {
    const { classes, register, seen, add } = createHarness();
    try {
      add(fakeModule("First", 0x1000));
      add(fakeModule("Second", 0x2000));
      await sleepMilliseconds(10);
      expect(seen).toEqual([]);

      register("First", "Second");
      await sleepMilliseconds(20);
      expect(seen).toEqual(["First,Second"]);

      await sleepMilliseconds(80);
      expect(seen).toEqual(["First,Second"]);
    } finally {
      classes.stop();
    }
  });

  it("tells about a module without registered classes once no other one loads, and again if they come later", async () => {
    const { classes, register, seen, add } = createHarness();
    try {
      add(fakeModule("Slow", 0x1000));
      await sleepMilliseconds(90);
      expect(seen).toEqual(["Slow"]);

      register("Slow");
      await sleepMilliseconds(40);
      expect(seen).toEqual(["Slow", "Slow"]);
    } finally {
      classes.stop();
    }
  });

  it("forgets a module that is unloaded before, and everything after stop()", async () => {
    const { classes, register, seen, listeners, add, remove } = createHarness();
    const module = fakeModule("Gone", 0x1000);
    try {
      add(module);
      remove(module);
      add(fakeModule("Stopped", 0x2000));
      classes.stop();
      register("Stopped");
      await sleepMilliseconds(80);

      expect(seen).toEqual([]);
      expect(listeners).toHaveLength(0);
    } finally {
      classes.stop();
    }
  });

  it("goes on with the other listeners if one fails", async () => {
    const { classes, register, seen, add } = createHarness();
    const errorSpy = spyOn(logger, "error").mockImplementation(() => {});
    try {
      classes.onLoaded(() => {
        throw new Error("listener failed");
      });
      const last: string[] = [];
      classes.onLoaded((modules) => last.push(modules[0].name));
      add(fakeModule("First", 0x1000));
      register("First");
      await sleepMilliseconds(20);

      expect([seen, last]).toEqual([["First"], ["First"]]);
      expect(errorSpy).toHaveBeenCalledWith("Failed to look up classes after a module loaded: Error: listener failed");
    } finally {
      errorSpy.mockRestore();
      classes.stop();
    }
  });

  it("tells about a bundle before NSBundle returns it to the app, with its classes registered", async () => {
    // Frameworks that the target app doesn't load by itself. The Simulator doesn't have all of them.
    const bundleOf = (name: string) => ObjC.classes.NSBundle.bundleWithPath_(`/System/Library/Frameworks/${name}.framework`);
    const [name, className] = [
      ["CoreNFC", "NFCReaderSession"],
      ["MultipeerConnectivity", "MCSession"],
      ["GameController", "GCController"],
      ["ReplayKit", "RPScreenRecorder"],
      ["GameKit", "GKLocalPlayer"],
    ].find(([name, className]) => Process.findModuleByName(name) === null && !(className in ObjC.classes) && bundleOf(name) !== null)!;
    const classes = new LoadedClasses();
    let isRegistered = false;
    classes.onLoaded((modules) => {
      if (modules.some((module) => module.name === name)) isRegistered = className in ObjC.classes;
    });
    try {
      const wasRegistered = await new Promise((resolve) =>
        ObjC.schedule(ObjC.mainQueue, () => {
          bundleOf(name).load();
          resolve(isRegistered);
        }),
      );

      expect(wasRegistered).toBe(true);
    } finally {
      classes.stop();
    }
  });
});
