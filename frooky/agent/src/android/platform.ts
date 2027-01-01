import Java from "frida-java-bridge";
import type { PlatformSpec } from "../shared/entryPoint";
import { AndroidStackTrace } from "./androidStackTrace";
import { prepareJavaHooks } from "./java/artChecks";
import { artVersion } from "./java/artVersion";
import { describeApp } from "./androidApp";
import { androidHookKinds } from "./androidHookKinds";
import { TargetReady } from "./targetReady";

const ANDROID_NOT_AVAILABLE = "[!] The agent is not run on an Android device. Make sure to run this version of the frooky agent on Android.";

export const androidPlatform: PlatformSpec = {
  platform: "android",
  assertAvailable() {
    if (!Java.available) throw new Error(ANDROID_NOT_AVAILABLE);
  },
  describeApp,
  artVersion: () => artVersion(),
  // Not Java.perform(), which waits until the app is loaded. Hooks that are already installed stay, unlike with deoptimizeBootImage().
  deoptimizeJava: () => Java.vm.perform(() => Java.deoptimizeEverything()),
  hookKinds: androidHookKinds,
  stackTrace: AndroidStackTrace,
  readiness: () => new TargetReady(),
  // Share the agent's frida-java-bridge with -l scripts; two bridges in one process recurse into each other's replacements.
  userScriptGlobals() {
    prepareJavaHooks();
    return [{ module: "frida-java-bridge", global: "Java", value: Java }];
  },
};
