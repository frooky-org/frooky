import { FrookyAgent } from "../FrookyAgent";
import { DEFAULT_SETTING_LOG_LEVEL } from "./defaultValues";
import type { InputFrookyConfig } from "./input/frookyConfig";
import type { HookSummaryRow } from "./output/frookyOutput";
import type { Hook } from "./hook/hook";
import type { HookKindDefinition } from "./hook/hookKind";
import type { LogLevel } from "./logger";
import type { Readiness, TargetPlatform } from "./platform";
import type { PlatformStackTrace } from "./platformStackTrace";
import type { UserScriptBridge } from "./userScript";
import { runUserScript } from "./userScript";

// As Frida describes an app that it lists.
export type AppInfo = { identifier: string; name?: string; version?: string; build?: string };

export type PlatformSpec = {
  platform: TargetPlatform;
  assertAvailable: () => void;
  describeApp: () => AppInfo;
  // The version of ART, which the host names if the app crashes before the hooks are ready. It must not need Java.
  artVersion?: () => string | undefined;
  // Makes ART interpret all Java code, for `--deoptimize-java`.
  deoptimizeJava?: () => void;
  hookKinds: () => HookKindDefinition[];
  stackTrace: PlatformStackTrace;
  readiness: () => Readiness;
  // The installed hooks that can't record a call on this device.
  unrecordableHooks?: (hooks: Hook[]) => Hook[];
  // Why an installed hook that can record calls misses some on this device.
  missedCalls?: (hook: Hook) => string | undefined;
  // Called when Frida unloads the script, also without prepareDetach(), e.g. after the host is gone.
  dispose?: () => void;
  userScriptGlobals: (source: string) => UserScriptBridge[] | Promise<UserScriptBridge[]>;
};

export function createRpcExports(spec: PlatformSpec): RpcExports {
  let frookyAgent: FrookyAgent | undefined;

  const initializedFrookyAgent = (): FrookyAgent => {
    if (!frookyAgent) {
      throw new Error("[!] frookyAgent is not initialized. Call initFrookyAgent() first.");
    }
    return frookyAgent;
  };

  // RPC calls run on Frida's JS thread. In spawn mode the host resumes the app once loadFrookyConfigs() has replied.
  return {
    async loadUserScript(name: string, source: string) {
      spec.assertAvailable();
      runUserScript(name, source, await spec.userScriptGlobals(source));
    },
    initFrookyAgent(logLevel?: LogLevel, keepEmptyFields?: boolean, reportSelfTermination?: boolean, fridaTypes?: boolean, holdBackApp?: boolean) {
      spec.assertAvailable();
      if (frookyAgent) {
        throw new Error("[!] frookyAgent is already initialized.");
      }
      if (spec.artVersion) send({ frooky: "art", version: spec.artVersion() });
      frookyAgent = new FrookyAgent({
        platform: spec.platform,
        hookKinds: spec.hookKinds(),
        stackTrace: spec.stackTrace,
        readiness: spec.readiness(),
        holdBackApp: holdBackApp ?? true,
        unrecordableHooks: spec.unrecordableHooks,
        missedCalls: spec.missedCalls,
        logLevel: logLevel ?? DEFAULT_SETTING_LOG_LEVEL,
        reportProgress: (progress) => send({ frooky: "progress", ...progress }),
        keepEmptyFields: keepEmptyFields ?? false,
        fridaTypes: fridaTypes ?? false,
      });
      if (reportSelfTermination) {
        frookyAgent.reportSelfTermination((termination, received) => {
          recv("selfTerminationReceived", received);
          send({ frooky: "selfTermination", ...termination });
        });
      }
      frookyAgent.reportCrashes((crash) => send({ frooky: "crash", ...crash }));
    },
    describeApp() {
      return spec.describeApp();
    },
    deoptimizeJava() {
      spec.deoptimizeJava?.();
    },
    loadFrookyConfigs(frookyConfigs: InputFrookyConfig[], configIds?: string[]) {
      return initializedFrookyAgent()
        .loadFrookyConfigs(frookyConfigs, configIds)
        .catch((e) => console.error(`Error loading frooky configs: ${String(e)}`));
    },
    hookStatistics() {
      return initializedFrookyAgent().hookStatistics();
    },
    hookSummary(): HookSummaryRow[] {
      return initializedFrookyAgent()
        .hookSummary()
        .map(
          ({ hookFile, kind, target, state, recorded, filtered, unrecorded, waitsFor, reason }) =>
            ({
              hookFile,
              kind,
              ...target,
              state,
              recorded,
              filtered,
              unrecorded,
              waitsFor,
              reason,
            }) as HookSummaryRow,
        );
    },
    checkFrookyConfigs(frookyConfigs: InputFrookyConfig[], configIds?: string[]) {
      return initializedFrookyAgent().checkFrookyConfigs(frookyConfigs, configIds);
    },
    // Frida calls it by this name, and waits until it is done. `reason` is "unload", also if the host was killed.
    async dispose(reason?: string) {
      spec.dispose?.();
      if (reason === "unload") await frookyAgent?.restoreMethods();
    },
    prepareDetach() {
      return frookyAgent?.prepareDetach();
    },
    updateFrookyConfig(configId: string, frookyConfig: InputFrookyConfig, retryNotFound?: boolean) {
      return initializedFrookyAgent()
        .updateFrookyConfig(frookyConfig, configId, retryNotFound ?? false)
        .catch((e) => console.error(`Error updating frooky config: ${String(e)}`));
    },
  };
}

export function createStandalone(spec: PlatformSpec, frookyConfigs: InputFrookyConfig[], configIds?: string[]): FrookyAgent {
  spec.assertAvailable();
  const frookyAgent = new FrookyAgent({
    platform: spec.platform,
    hookKinds: spec.hookKinds(),
    stackTrace: spec.stackTrace,
    readiness: spec.readiness(),
    unrecordableHooks: spec.unrecordableHooks,
    missedCalls: spec.missedCalls,
    logLevel: "debug",
  });
  void frookyAgent.loadFrookyConfigs(frookyConfigs, configIds);
  return frookyAgent;
}
