import type { Cached } from "../cache";
import { cached, lazy } from "../cache";
import { CURRENT_PLATFORM } from "../platform";
import { moduleRegistry } from "./moduleRegistry";

// `name` is e.g. "atoi+0x8", on iOS without the offset. Without a function there, it is the offset in the module.
export type SymbolName = { name: string | null; moduleName: string | null };

// Sorted by address, as offsets in the module.
export type ModuleFunctions = { base: NativePointer; starts: Uint32Array; ends: Uint32Array; highestEnds: Uint32Array; names: string[] };

const onIos = CURRENT_PLATFORM === "ios";

export function readFunctions(module: Module): ModuleFunctions {
  const { base } = module;
  const found = new Map<number, { name: string; size: number }>();
  const add = (name: string, address: NativePointer, size: number) => {
    const start = address.sub(base).toUInt32();
    if (!found.has(start)) found.set(start, { name, size });
  };
  for (const { type, name, address, size } of module.enumerateExports()) {
    // Frida adds functions of the linker by another name and without a size.
    if (type === "function" && size !== undefined) add(name, address, size);
  }
  for (const { type, name, address, size, section } of module.enumerateSymbols()) {
    if (type === "function" && section !== undefined) add(name, address, size ?? 0);
  }

  const starts = Uint32Array.from(found.keys()).sort();
  const ends = new Uint32Array(starts.length);
  const highestEnds = new Uint32Array(starts.length);
  const names: string[] = [];
  let highestEnd = 0;
  starts.forEach((start, i) => {
    const { name, size } = found.get(start)!;
    names.push(name);
    // Some functions in assembly have no size.
    ends[i] = start + Math.max(size, 1);
    highestEnds[i] = highestEnd = Math.max(highestEnd, ends[i]);
  });
  return { base, starts, ends, highestEnds, names };
}

// Functions can overlap. The one that starts closest before the offset counts.
export function nameAt({ starts, ends, highestEnds, names }: ModuleFunctions, offset: number): string {
  let low = 0;
  let high = starts.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (starts[middle] <= offset) low = middle + 1;
    else high = middle;
  }
  for (let i = low - 1; i >= 0 && highestEnds[i] > offset; i--) {
    if (ends[i] > offset) return offset === starts[i] ? names[i] : `${names[i]}+0x${(offset - starts[i]).toString(16)}`;
  }
  return `0x${offset.toString(16)}`;
}

const functionsOf: Cached<Module, ModuleFunctions> = cached(
  (module: Module) => {
    forgetUnloadedModules();
    return readFunctions(module);
  },
  { keyOf: (module) => module.base.toString() },
);

// Another library can be loaded at the same address.
const forgetUnloadedModules = lazy(() => moduleRegistry.onUnloadSync((module) => functionsOf.clear(({ base }) => base.equals(module.base))));

// On Android, DebugSymbol.fromAddress() reads the functions of all loaded modules, which takes about 200 MB, and searches all of
// them for each address. On iOS, it takes little memory and time.
export function symbolAt(address: NativePointer): SymbolName {
  if (onIos) return DebugSymbol.fromAddress(address);
  const module = moduleRegistry.findByAddress(address);
  if (module === null) return { name: null, moduleName: null };
  return { name: nameAt(functionsOf(module), address.sub(module.base).toUInt32()), moduleName: module.name };
}

// As DebugSymbol shows it, e.g. "0x7ccb4015d23e libc.so!atoi+0x8".
export function describeAddress(address: NativePointer): string {
  if (onIos) return DebugSymbol.fromAddress(address).toString();
  const { name, moduleName } = symbolAt(address);
  return moduleName === null ? address.toString() : `${address} ${moduleName}!${name}`;
}
