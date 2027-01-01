import type { NativeHook } from "../shared/native/hook/nativeHook";
import type { Hook } from "../shared/hook/hook";
import { isInApp } from "./appBundle";
import type { ObjcHook } from "./objc/hook/objcHook";
import type { SwiftHook } from "./swift/hook/swiftHook";

const GRAFTED_SECTION = /\.__FRIDA_DATA\d*\./;
const GRAFTED_CODE_SECTION = /\.__FRIDA_TEXT\d*\./;

type ImportableHook = NativeHook & SwiftHook;

// What the app's binaries call through their imports, which Frida only sees if gum-graft prepared them.
class AppImports {
  private readonly addresses = new Set<string>();
  private readonly modules = new Set<string>();
  // Of Swift: what an app needs to call a method of a class of a library with `super`.
  private readonly lookedUpMethods = new Set<string>();
  private readonly lookedUpClasses = new Set<string>();
  // Those that call `dlsym()`.
  private readonly lookingUp: Module[] = [];
  // The names of the binaries without gum-graft that import a function, by its address.
  private readonly unprepared = new Map<string, string>();

  update(): void {
    for (const module of Process.enumerateModules()) {
      if (this.modules.has(module.path)) continue;
      this.modules.add(module.path);
      if (!isInApp(module.base) || isGadget(module)) continue;
      const isPrepared = module.enumerateSections().some(({ id }) => GRAFTED_SECTION.test(id));
      for (const { name, address } of module.enumerateImports()) {
        if (name === "dlsym") this.lookingUp.push(module);
        if (/^_?\$s.*Tq$/.test(name)) this.lookedUpMethods.add(mangledName(name));
        else if (/^_?\$s.*CMu$/.test(name)) this.lookedUpClasses.add(mangledName(name).slice(0, -"Mu".length));
        if (!address) continue;
        if (isPrepared) this.addresses.add(address.strip().toString());
        else this.unprepared.set(address.strip().toString(), module.name);
      }
    }
  }

  // Why calls of a function of iOS can be missing that the app makes.
  missedCallsOf({ address, mangledSymbol, symbolName }: ImportableHook): string | undefined {
    const unprepared = this.unprepared.get(address.strip().toString());
    if (unprepared) return `${unprepared} wasn't prepared with gum-graft, and calls them too`;
    if (mangledSymbol && this.callsSuper(mangledName(mangledSymbol)))
      return "a class of the app calls them with `super`, which frooky can't see without a jailbreak";
    if (symbolName && this.lookingUp.some((module) => hasText(module, symbolName)))
      return "the app contains their names, and seems to call what dlsym() returns for them";
    return undefined;
  }

  private callsSuper(symbol: string): boolean {
    const method = symbol.replace(/(?:Tj)?(?:Tu)?$/, "");
    return this.lookedUpMethods.has(`${method}Tq`) && [...this.lookedUpClasses].some((name) => method.startsWith(name));
  }

  has(address: NativePointer): boolean {
    return this.addresses.has(address.strip().toString());
  }
}

const isGadget = ({ name }: Module): boolean => /gadget/i.test(name);
const mangledName = (symbol: string): string => symbol.replace(/^_/, "");

// Whether the binary has exactly this string.
function hasText(module: Module, text: string): boolean {
  const bytes = [0, ...Array.from(text, (character) => character.charCodeAt(0)), 0];
  const pattern = bytes.map((byte) => byte.toString(16).padStart(2, "0")).join(" ");
  return module
    .enumerateSections()
    .some(({ id, address, size }) => id.endsWith("__TEXT.__cstring") && Memory.scanSync(address, size, pattern).length > 0);
}

// gum-graft replaces the first instruction of each function it prepares by a branch to one of its trampolines.
export function isPreparedByGumGraft(address: NativePointer): boolean {
  const instruction = address.readU32();
  if (instruction >>> 26 !== 0b000101) return false;
  const target = address.add(((instruction << 6) >> 6) * 4);
  const sections = Process.findModuleByAddress(address)?.enumerateSections() ?? [];
  return sections.some(
    ({ id, address: start, size }) => GRAFTED_CODE_SECTION.test(id) && target.compare(start) >= 0 && target.compare(start.add(size)) < 0,
  );
}

// Read when the agent loads: an import isn't listed any more once its function is hooked, also by a user script.
const appImports = Process.codeSigningPolicy === "required" ? new AppImports() : undefined;
appImports?.update();

// The hooks that can't record a call, although attaching them worked: without a jailbreak, Frida only sees the calls of a
// function of iOS that go through an import of the app.
export function unrecordableHooks(hooks: Hook[]): Hook[] {
  if (!appImports) return [];
  appImports.update();
  return hooks.filter((hook) => {
    if ((hook as ObjcHook).objcClass !== undefined) return false;
    const { address, allocatingAddress } = hook as ImportableHook;
    return ![address, allocatingAddress].some((entry) => entry && (isInApp(entry) || appImports.has(entry)));
  });
}

// Why a hook can miss calls of the app without a word, although it records others.
export function missedCalls(hook: Hook): string | undefined {
  if (!appImports || (hook as ObjcHook).objcClass !== undefined) return undefined;
  const { address } = hook as ImportableHook;
  return isInApp(address) ? undefined : appImports.missedCallsOf(hook as ImportableHook);
}
