import ObjC from "frida-objc-bridge";
import { moduleRegistry } from "../../../../shared/gum/moduleRegistry";
import { isAppImage, isInApp } from "../../../appBundle";

// imp_implementationWithBlock() gives a method the address of code there, which calls a block of the app.
const BLOCK_TRAMPOLINES = "libobjc-trampolines.dylib";

// Of the methods that frooky has swizzled, by the address of its callback.
export const originalImplementations = new Map<string, NativePointer>();

let implementationOf: NativeFunction<NativePointer, [NativePointer, NativePointer]> | undefined;

// Code in no module was created at runtime, e.g. by a script.
function isPlatformCode(implementation: NativePointer): boolean {
  const address = originalImplementations.get(implementation.strip().toString()) ?? implementation;
  const module = moduleRegistry.findByAddress(address.strip());
  return module !== null && module !== undefined && module.name !== BLOCK_TRAMPOLINES && !isInApp(address);
}

// Also a class that was created at runtime, which is in no image. A generic class of Swift is in the one that declares it.
export function isAppClass(objcClass: NativePointer): boolean {
  const image = ObjC.api.class_getImageName(objcClass).readUtf8String();
  return image === null || isAppImage(image);
}

// Whether the app has one of these methods in a subclass or a category, or has replaced it.
export function hasAppCode(objcClass: NativePointer, methods: readonly string[]): boolean {
  implementationOf ??= new NativeFunction(Module.getGlobalExportByName("class_getMethodImplementation"), "pointer", ["pointer", "pointer"]);
  return methods.some((name) => !isPlatformCode(implementationOf!(objcClass, ObjC.selector(name))));
}
