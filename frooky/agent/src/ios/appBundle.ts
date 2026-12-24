import ObjC from "frida-objc-bridge";
import type { AppInfo } from "../shared/entryPoint";
import { moduleRegistry } from "../shared/gum/moduleRegistry";

// On a device, dyld names the app's binary without /private and its embedded frameworks with it.
function appBundleOf(path: string): string | undefined {
  return /^(?:\/private)?(\/.*?\.app\/)/.exec(path)?.[1];
}

// Whether the code is the app's own or that of a framework it embeds, and not a part of iOS.
export function isInApp(address: NativePointer): boolean {
  const module = moduleRegistry.findByAddress(address.strip());
  const bundle = module && appBundleOf(module.path);
  return bundle ? bundle === appBundleOf(Process.mainModule.path) : false;
}

export function describeApp(): AppInfo {
  const bundle = ObjC.classes.NSBundle.mainBundle();
  const read = (key: string): string | undefined => bundle.objectForInfoDictionaryKey_(key)?.toString();
  return {
    identifier: String(bundle.bundleIdentifier()),
    name: read("CFBundleDisplayName") ?? read("CFBundleName"),
    version: read("CFBundleShortVersionString"),
    build: read("CFBundleVersion"),
  };
}
