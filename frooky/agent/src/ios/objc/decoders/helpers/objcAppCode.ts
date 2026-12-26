import ObjC from "frida-objc-bridge";
import { moduleRegistry } from "../../../../shared/gum/moduleRegistry";
import { isInApp } from "../../../appBundle";

// imp_implementationWithBlock() gives a method the address of code there, which calls a block of the app.
const BLOCK_TRAMPOLINES = "libobjc-trampolines.dylib";

let implementationOf: NativeFunction<NativePointer, [NativePointer, NativePointer]> | undefined;

// Code in no module was created at runtime, e.g. by a script.
function isPlatformCode(address: NativePointer): boolean {
  const module = moduleRegistry.findByAddress(address.strip());
  return module !== null && module !== undefined && module.name !== BLOCK_TRAMPOLINES && !isInApp(address);
}

// Whether the app has one of these methods in a subclass or a category, or has replaced it.
export function hasAppCode(objcClass: NativePointer, methods: readonly string[]): boolean {
  implementationOf ??= new NativeFunction(Module.getGlobalExportByName("class_getMethodImplementation"), "pointer", ["pointer", "pointer"]);
  return methods.some((name) => !isPlatformCode(implementationOf!(objcClass, ObjC.selector(name))));
}
