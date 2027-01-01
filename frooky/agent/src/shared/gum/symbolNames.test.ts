import { CURRENT_PLATFORM } from "../platform";
import { describeAddress, nameAt, readFunctions, symbolAt } from "./symbolNames";

const onAndroid = CURRENT_PLATFORM === "android";
const describeOnAndroid = onAndroid ? describe : describe.skip;
const atoi = Module.getGlobalExportByName("atoi");

type Function = [name: string, offset: number, size?: number];

function moduleWith(exported: Function[], symbols: Function[]): Module {
  const base = ptr(0x10000);
  const toSymbols = (functions: Function[]) =>
    functions.map(([name, offset, size]) => ({ type: "function", name, address: base.add(offset), size, section: { id: "1" } }));
  return { base, enumerateExports: () => toSymbols(exported), enumerateSymbols: () => toSymbols(symbols) } as unknown as Module;
}

describe("nameAt()", () => {
  const nameIn = (module: Module, offset: number) => nameAt(readFunctions(module), offset);

  it("names the function that contains the offset, with the offset in it, and the offset in the module without one", () => {
    const module = moduleWith([["open", 0x100, 0x20]], [["helper", 0x200, 0x10]]);

    expect([0xff, 0x100, 0x11f, 0x120, 0x20f, 0x210].map((offset) => nameIn(module, offset))).toEqual([
      "0xff",
      "open",
      "open+0x1f",
      "0x120",
      "helper+0xf",
      "0x210",
    ]);
  });

  it("takes the function that starts closest before the offset if several contain it", () => {
    const module = moduleWith(
      [],
      [
        ["outer", 0x100, 0x100],
        ["inner", 0x120, 0x10],
      ],
    );

    expect([0x11f, 0x121, 0x130].map((offset) => nameIn(module, offset))).toEqual(["outer+0x1f", "inner+0x1", "outer+0x30"]);
  });

  it("takes the exported name of a function with several names", () => {
    expect(nameIn(moduleWith([["malloc", 0x100, 0x20]], [["je_malloc", 0x100, 0x20]]), 0x104)).toBe("malloc+0x4");
  });

  it("ignores the name of an export without a size, which Frida adds for the linker", () => {
    expect(nameIn(moduleWith([["dlopen", 0x100]], [["__dl_dlopen", 0x100, 0x20]]), 0x104)).toBe("__dl_dlopen+0x4");
  });

  it("names a function of size 0 only at its start", () => {
    const module = moduleWith([], [["entry", 0x100, 0]]);

    expect([0x100, 0x101].map((offset) => nameIn(module, offset))).toEqual(["entry", "0x101"]);
  });
});

describe("symbolAt()", () => {
  it("names a function of the system, on Android with the offset", () => {
    expect(symbolAt(atoi.add(8))).toMatchObject(
      onAndroid ? { name: "atoi+0x8", moduleName: "libc.so" } : { name: "atoi", moduleName: "libsystem_c.dylib" },
    );
  });

  it("names nothing outside a module", () => {
    expect(symbolAt(Memory.alloc(8))).toMatchObject({ name: null, moduleName: null });
  });
});

describeOnAndroid("symbolAt() on Android", () => {
  it("names a function that the library doesn't export, e.g. of ART", () => {
    const art = Process.getModuleByName("libart.so");
    const name = "art_quick_generic_jni_trampoline";
    expect(art.findExportByName(name)).toBeNull();

    expect(symbolAt(art.findSymbolByName(name)!.add(4))).toEqual({ name: `${name}+0x4`, moduleName: "libart.so" });
  });

  it("names the functions of a library that is loaded again", () => {
    const RTLD_NOW = 2;
    const library = "libneuralnetworks.so";
    const dlopen = new NativeFunction(Module.getGlobalExportByName("dlopen"), "pointer", ["pointer", "int"]);
    const dlclose = new NativeFunction(Module.getGlobalExportByName("dlclose"), "int", ["pointer"]);

    for (let i = 0; i < 2; i++) {
      const handle = dlopen(Memory.allocUtf8String(library), RTLD_NOW);
      const address = Process.getModuleByName(library).getExportByName("ANeuralNetworksMemory_free").add(1);
      expect(symbolAt(address)).toEqual({ name: "ANeuralNetworksMemory_free+0x1", moduleName: library });
      dlclose(handle);
      expect(symbolAt(address).moduleName).not.toBe(library);
    }
  });
});

describe("describeAddress()", () => {
  it("shows the address, the module and the function", () => {
    const address = atoi.add(8);

    expect(describeAddress(address)).toBe(onAndroid ? `${address} libc.so!atoi+0x8` : `${address} libsystem_c.dylib!atoi`);
  });

  it("shows only an address outside a module", () => {
    const address = Memory.alloc(8);

    expect(describeAddress(address)).toBe(address.toString());
  });
});
