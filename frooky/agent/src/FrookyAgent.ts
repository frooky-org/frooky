import { hookedAddresses } from "./shared/gum/hookedAddresses";
import type { SelfTerminationReport } from "./shared/gum/selfTermination";
import { watchSelfTermination } from "./shared/gum/selfTermination";
import { setReadiness, watchLinker } from "./shared/gum/unsafeContext";
import type { CrashHookLookup, CrashReport } from "./shared/crashReporter";
import { combineCrashHookLookups, installCrashReporter } from "./shared/crashReporter";
import { DEFAULT_FROOKY_SETTINGS, DEFAULT_SETTING_LOG_LEVEL, PROGRESS_INTERVAL_MS } from "./shared/defaultValues";
import type { BaseEvent } from "./shared/event/baseEvent";
import { mergeSameRecords, onCallGroupClosed, openCallGroupOfThread } from "./shared/event/callGroup";
import { EventSender } from "./shared/event/eventSender";
import type { HookEvent } from "./shared/event/hookEvent";
import type { HookState, HookStateDetails } from "./shared/event/hookStateEvent";
import { HookStateEvent } from "./shared/event/hookStateEvent";
import type { InputFrookyConfig } from "./shared/input/frookyConfig";
import type { HookTarget } from "./shared/output/frookyOutput";
import { mergeSettings } from "./shared/input/inputSettings";
import type { HookToResolve, LoadedHookEntry } from "./shared/hook/configDiff";
import { diffConfig } from "./shared/hook/configDiff";
import type { Hook, HookKind } from "./shared/hook/hook";
import { countRecordedCall } from "./shared/hook/hook";
import type { CheckedHook, HookedSummary, HookProgress, HookStatistic, HookSummary, LoadSummary } from "./shared/hook/hookDescriptions";
import { configLabel, describeConfig, describeLoad } from "./shared/hook/hookDescriptions";
import type { HookKindDefinition } from "./shared/hook/hookKind";
import { COLLECTION_KINDS, normalizeKindHooks } from "./shared/hook/hookKind";
import type { HookManager, LaterHooks, Resolution } from "./shared/hook/hookManager";
import { isWaiting } from "./shared/hook/hookManager";
import type { DescribedHook } from "./shared/hook/hookRegistry";
import { HookRegistry } from "./shared/hook/hookRegistry";
import type { SkippedHook } from "./shared/hook/skippedHooks";
import { collectSkippedHooks, describeHookTarget } from "./shared/hook/skippedHooks";
import { unwoundCalls } from "./shared/hook/unwoundCalls";
import { setTimeoutOnJsThread } from "./shared/jsThread";
import type { LogLevel } from "./shared/logger";
import { logger } from "./shared/logger";
import { setFridaTypesInLogs } from "./shared/logTypeName";
import type { Readiness, TargetPlatform } from "./shared/platform";
import { ImmediateReadiness, platformDisplayName } from "./shared/platform";
import type { PlatformStackTrace } from "./shared/platformStackTrace";
import { errorMessage, plural } from "./shared/utils";

type LoadedHookKind = HookKindDefinition & { manager: HookManager<any, any, any> };
type InstalledHook = { hook: Hook; manager: HookManager<any, any, any> };

// One for all versions of a hook file, so that a hook that is found later gets the current `hookFile`.
type LoadedConfig = {
  // The path of the hook file, or a number for a config without one.
  readonly configId: string;
  // Its unique name in log messages, which hook managers get as `source`.
  readonly label: string;
  // Its id in the output.
  hookFile: string;
  // By their JSON text.
  skippedHooks: Map<string, SkippedHook>;
};

const RECORDABLE_CHECK_DELAY_MS = 100;
const MAX_UNRECORDABLE_EXAMPLES = 5;

const examplesOf = (targets: ReadonlySet<string>): string =>
  [...targets].slice(0, MAX_UNRECORDABLE_EXAMPLES).join(", ") + (targets.size > MAX_UNRECORDABLE_EXAMPLES ? ", ..." : "");

export type FrookyAgentOptions = {
  platform: TargetPlatform;
  hookKinds: HookKindDefinition[];
  stackTrace: PlatformStackTrace;
  readiness?: Readiness;
  // Whether the app waits at targetReady until the hooks that waited for it are installed.
  holdBackApp?: boolean;
  unrecordableHooks?: (hooks: Hook[]) => Hook[];
  missedCalls?: (hook: Hook) => string | undefined;
  logLevel?: LogLevel;
  reportProgress?: (progress: HookProgress) => void;
  sendEvents?: (events: BaseEvent[]) => void;
  keepEmptyFields?: boolean;
  fridaTypes?: boolean;
};

const hookFileOf = ({ metadata }: InputFrookyConfig, configId: string): string => metadata?.id ?? configId;

const isPending = ({ state }: LoadedHookEntry): boolean => state === "resolving" || state === "waiting";

// Adds a promise that resolves once the returned function is called.
function addPromise(promises: Promise<void>[]): () => void {
  let resolvePromise: () => void = () => {};
  promises.push(new Promise<void>((resolve) => (resolvePromise = resolve)));
  return resolvePromise;
}

function describeDeclarations(declarations: ReadonlyMap<LoadedHookKind, unknown[]>): string {
  const counts = [...declarations].filter(([, { length }]) => length > 0).map(([{ name }, { length }]) => plural(length, `${name} hook`));
  return counts.length > 0 ? counts.join(" and ") : "0 hooks";
}

function summarizeHooked(entries: LoadedHookEntry[]): HookedSummary {
  const hookedBy = (ofMethods: boolean) =>
    entries.reduce((count, { hooksMethods, hookedCount = 0 }) => (hooksMethods === ofMethods ? count + hookedCount : count), 0);
  return {
    hookedMethods: hookedBy(true),
    hookedFunctions: hookedBy(false),
    waiting: entries.filter(({ state }) => state === "waiting").length,
    notFound: entries.filter(({ state }) => state === "notFound").length,
  };
}

export class FrookyAgent {
  private readonly eventSender: EventSender;
  private readonly platform: TargetPlatform;
  private readonly hookKinds: LoadedHookKind[];
  private readonly kindsByName: Map<HookKind, LoadedHookKind>;
  private readonly registry = new HookRegistry();
  private readonly fridaTypes: boolean;
  // By `configId`.
  private readonly loadedConfigs = new Map<string, LoadedConfig>();
  // The hooks whose `hooked` record is written.
  private readonly announcedHooks = new WeakSet<Hook>();
  private readonly reportProgress?: (progress: HookProgress) => void;
  private readonly unrecordableHooks?: (hooks: Hook[]) => Hook[];
  private readonly missedCalls?: (hook: Hook) => string | undefined;
  // Until checkRecordable() looks at them.
  private readonly newlyInstalled = new Map<LoadedConfig, InstalledHook[]>();
  // Resolves once the target's own code is loaded and about to run (immediately on iOS and when attaching).
  // Target class lookups, non-early native hooks, and Java frames in native stack traces wait for it.
  public readonly targetReady: Promise<void>;
  public isTargetReady = false;
  private readonly targetReadyMarked: Promise<void>;
  private readonly targetReadyLookups: Promise<void>[] = [];
  private readonly lookupCancellations = new WeakMap<LoadedHookEntry, (() => void)[]>();
  private progressReportScheduled = false;
  private progressStopped = false;
  private readonly stackTrace: PlatformStackTrace;
  private selfTerminationWatch?: { detach(): void };

  constructor(options: FrookyAgentOptions) {
    const {
      platform,
      hookKinds,
      stackTrace,
      readiness = ImmediateReadiness,
      holdBackApp = true,
      unrecordableHooks,
      missedCalls,
      logLevel = DEFAULT_SETTING_LOG_LEVEL,
      reportProgress,
      sendEvents,
      keepEmptyFields = false,
      fridaTypes = false,
    } = options;
    if (Process.pointerSize !== 8) {
      throw new Error(
        `[!] frooky supports only 64-bit processes (arm64, x86_64), but this process is ${Process.arch} (${Process.pointerSize * 8}-bit). An app that ships only 32-bit native libraries runs as a 32-bit process.`,
      );
    }
    this.eventSender = new EventSender({ ...(sendEvents ? { sendFn: sendEvents } : {}), keepEmptyFields, fridaTypes });
    this.fridaTypes = fridaTypes;
    onCallGroupClosed((events) => {
      for (const event of mergeSameRecords(events, keepEmptyFields, fridaTypes)) this.eventSender.push(event);
    });
    logger.setVerbosity(logLevel);
    setFridaTypesInLogs(fridaTypes);
    logger.info(`Agent init: ${platformDisplayName(platform)} (${Process.platform}/${Process.arch}), pid ${Process.id}, Frida ${Frida.version}`);
    if (logger.isEnabled("debug")) logger.debug(`Target process:\n${JSON.stringify(Process, null, 2)}`);

    this.eventSender.start();

    this.stackTrace = stackTrace;
    this.platform = platform;
    this.reportProgress = reportProgress;
    this.unrecordableHooks = unrecordableHooks;
    this.missedCalls = missedCalls;
    this.targetReady = readiness.promise;
    if (readiness.isReady) {
      this.prepareStackTrace(stackTrace);
      this.isTargetReady = true;
      setReadiness(ImmediateReadiness);
      this.targetReadyMarked = Promise.resolve();
    } else {
      const agent = this;
      setReadiness({
        promise: readiness.promise,
        get isReady() {
          return agent.isTargetReady;
        },
      });
      this.targetReadyMarked = readiness.promise.then(() => {
        this.prepareStackTrace(stackTrace);
        this.isTargetReady = true;
        logger.info("targetReady: the app's code is loaded and about to run, installing the hooks that waited for it");
      });
    }
    watchLinker();
    this.hookKinds = hookKinds.map((hookKind) => ({ ...hookKind, manager: hookKind.createManager(this) }));
    this.kindsByName = new Map(this.hookKinds.map((hookKind) => [hookKind.kind, hookKind]));
    if (holdBackApp) readiness.holdBack?.(this);
  }

  private prepareStackTrace(stackTrace: PlatformStackTrace): void {
    try {
      stackTrace.prepare?.();
    } catch (e) {
      logger.warn(`Failed to prepare the stack traces at targetReady, native hooks' stack traces may lack Java frames: ${e}`);
    }
  }

  public hookManager<T extends HookManager<any, any, any> = HookManager<any, any, any>>(kind: HookKind): T | undefined {
    return this.kindsByName.get(kind)?.manager as T | undefined;
  }

  private kindOf(kind: HookKind): LoadedHookKind {
    return this.kindsByName.get(kind)!;
  }

  public whenTargetReadyHandled(): Promise<void> {
    return this.targetReadyMarked.then(() => Promise.all(this.targetReadyLookups)).then(() => undefined);
  }

  // Resolves once initial lookups settle (spawn mode resumes the app then); targetReady and late hooks keep resolving.
  public loadFrookyConfigs(inputFrookyConfigs: InputFrookyConfig[], configIds?: string[]): Promise<void> {
    const initializing: Promise<void>[] = [];
    const allLoaded = Promise.all(
      inputFrookyConfigs.map((inputFrookyConfig, i) =>
        this.applyFrookyConfig(inputFrookyConfig, configIds?.[i], false, initializing)
          .then((summary) => {
            logger.info(`Loaded ${describeConfig(inputFrookyConfig, configIds?.[i])}: ${describeLoad(summary)}`);
          })
          .catch((e) => {
            logger.error(`Error during loading of the frooky config: ${String(e)}`);
          }),
      ),
    );
    // Report even if no config was valid so the host stops waiting.
    void allLoaded.then(() => this.scheduleProgressReport());
    return Promise.all(initializing).then(() => undefined);
  }

  // The diff runs before the first await so consecutive reloads apply in order.
  public async updateFrookyConfig(inputFrookyConfig: InputFrookyConfig, configId?: string, retryNotFound = false) {
    const isReload = configId !== undefined && this.registry.has(configId);
    const summary = await this.applyFrookyConfig(inputFrookyConfig, configId, retryNotFound);
    this.scheduleProgressReport();
    const verb = !isReload ? "Loaded" : retryNotFound ? "Reloaded" : "Updated";
    logger.info(`${verb} ${describeConfig(inputFrookyConfig, configId)}: ${describeLoad(summary)}`);
  }

  private async applyFrookyConfig(
    config: InputFrookyConfig,
    configId?: string,
    retryNotFound = false,
    initializing: Promise<void>[] = [],
  ): Promise<LoadSummary> {
    const loaded = this.findOrAddConfig(config, configId);
    logger.debug(`Parsing ${loaded.label}`);
    this.warnAboutUnsupportedParts(config, loaded);
    const { declarations, skipped } = this.normalize(config, loaded);
    const { entries, toResolve, removedEntries, ...changes } = diffConfig(this.registry.get(loaded.configId), declarations, retryNotFound);

    const entriesToResolve = [...toResolve.values()].flat().map(({ entry }) => entry);
    for (const entry of entriesToResolve) this.markResolving(entry);
    for (const entry of removedEntries) this.removeHooks(entry, loaded);
    this.registry.set(loaded.configId, entries);
    this.updateHookFile(loaded, hookFileOf(config, loaded.configId), entries.values());
    this.updateSkippedHooks(loaded, skipped);
    logger.info(`Parsed ${loaded.label}: ${describeDeclarations(declarations)}, ${entriesToResolve.length} to resolve`);
    this.scheduleProgressReport();

    await Promise.all(
      this.hookKinds.map((hookKind) => this.resolveAndRegisterHooks(hookKind, toResolve.get(hookKind.kind) ?? [], loaded, initializing)),
    );
    return { ...changes, ...summarizeHooked(entriesToResolve) };
  }

  private findOrAddConfig(config: InputFrookyConfig, configId?: string): LoadedConfig {
    const id = this.registry.idOf(configId);
    const known = this.loadedConfigs.get(id);
    if (known) return known;
    const name = describeConfig(config, configId);
    // The path of a hook file in the current folder is only its name.
    const path = configId === name ? `./${name}` : configId;
    const loaded: LoadedConfig = {
      configId: id,
      // Another hook file can have the same name.
      label: this.configLabeled(name) ? (path ?? `${name} ${id}`) : name,
      hookFile: hookFileOf(config, id),
      skippedHooks: new Map(),
    };
    this.loadedConfigs.set(id, loaded);
    return loaded;
  }

  private configLabeled(label?: string): LoadedConfig | undefined {
    return [...this.loadedConfigs.values()].find((loaded) => loaded.label === label);
  }

  private warnAboutUnsupportedParts({ metadata, hookCollections }: InputFrookyConfig, { label }: LoadedConfig): void {
    const displayName = platformDisplayName(this.platform);
    const declaredPlatform = metadata?.platform;
    if (declaredPlatform !== undefined && declaredPlatform.toLowerCase() !== this.platform) {
      logger.warn(
        `The platform declared in the frooky configuration does not match the actual platform (${displayName}). Not all hooks may be valid.`,
      );
    }

    const unsupportedNames = new Set<string>();
    for (const collection of hookCollections) {
      if (this.hookKinds.some((hookKind) => hookKind.isCollection(collection))) continue;
      const known = COLLECTION_KINDS.find((candidate) => candidate.isCollection(collection));
      if (known) unsupportedNames.add(known.name);
    }
    for (const name of unsupportedNames) {
      logger.warn(`Skipping the ${name} hook collections of ${label}: ${displayName} has no ${name} hooks`);
    }
  }

  private normalize(config: InputFrookyConfig, { label }: LoadedConfig) {
    const settings = mergeSettings(DEFAULT_FROOKY_SETTINGS, config.settings);
    const declarations = new Map<LoadedHookKind, unknown[]>();
    const { skipped } = collectSkippedHooks(() => {
      for (const hookKind of this.hookKinds) {
        logger.debug(`Normalizing '${hookKind.kind}' hooks`);
        declarations.set(hookKind, normalizeKindHooks(hookKind, config, settings, label));
      }
    });
    return { declarations, skipped };
  }

  // The hooks that stay move to the new id of their hook file.
  private updateHookFile(loaded: LoadedConfig, hookFile: string, entries: Iterable<LoadedHookEntry>): void {
    this.registry.setHookFile(loaded.configId, hookFile);
    const previousHookFile = loaded.hookFile;
    if (hookFile === previousHookFile) return;
    loaded.hookFile = hookFile;
    for (const entry of entries) {
      if (entry.state === "resolving") continue;
      this.writeRemovedRecords(entry, previousHookFile);
      if (entry.state === "installed") {
        this.tagHooks(entry.hooks ?? [], loaded.label);
        this.writeHookedRecords(entry.kind, entry.hooks ?? []);
      } else {
        this.writeDeclarationRecord(entry, loaded);
      }
    }
    // updateSkippedHooks() writes those of the new version with the new id.
    for (const { kind, target } of loaded.skippedHooks.values()) this.writeHookRecord("removed", previousHookFile, kind, target);
    loaded.skippedHooks = new Map();
  }

  private updateSkippedHooks(loaded: LoadedConfig, skipped: SkippedHook[]): void {
    const { hookFile, skippedHooks: known } = loaded;
    const current = new Map(skipped.map((hook) => [JSON.stringify(hook), hook]));
    loaded.skippedHooks = current;
    for (const [key, { kind, target }] of known) {
      if (!current.has(key)) this.writeHookRecord("removed", hookFile, kind, target);
    }
    for (const [key, { kind, target, reason }] of current) {
      if (!known.has(key)) this.writeHookRecord("skipped", hookFile, kind, target, { reason });
    }
  }

  // Adds to `initializing` and targetReadyLookups before the first await, so that callers can await them.
  private async resolveAndRegisterHooks(
    { kind, manager }: LoadedHookKind,
    hooksToResolve: HookToResolve[],
    loaded: LoadedConfig,
    initializing: Promise<void>[],
  ): Promise<void> {
    if (hooksToResolve.length === 0) return;
    const markInitialized = addPromise(initializing);
    const markLookedUp = this.isTargetReady ? () => {} : addPromise(this.targetReadyLookups);
    const entries = hooksToResolve.map(({ entry }) => entry);
    const declarations = hooksToResolve.map(({ declaration }) => declaration);
    try {
      const resolutions = await manager.resolveHooks(declarations, loaded.label, this.laterHooks(entries, loaded));
      const lookups = resolutions.map((resolution, i) => this.settleLookup(entries[i], resolution, loaded));
      markInitialized();
      const waits = await Promise.all(lookups);
      const waiting = entries.filter((_, i) => waits[i]);
      this.markWaiting(waiting, loaded);
    } catch (e) {
      for (const entry of entries) this.markNotFound(entry, loaded, errorMessage(e));
      logger.error(`Error while resolving ${kind} hooks of ${loaded.label}: ${String(e)}`);
    } finally {
      markInitialized();
      markLookedUp();
    }
  }

  // Installs what is found already before it returns. Resolves to whether the declaration waits until something loads.
  private async settleLookup(entry: LoadedHookEntry, resolution: Resolution<Hook[] | null>, loaded: LoadedConfig): Promise<boolean> {
    const { manager } = this.kindOf(entry.kind);
    try {
      const result = resolution instanceof Promise ? await resolution : resolution;
      entry.isSearching = false;
      if (isWaiting(result)) {
        if (result.waitsFor !== undefined) entry.waitsFor = result.waitsFor;
        void this.settleLookup(entry, result.waiting, loaded);
        return true;
      }
      if (!result) this.markNotFound(entry, loaded);
      // Its lookup can have installed them before the declaration was removed.
      else if (entry.state === "removed") manager.unregisterHooks(result);
      else this.addHooks(entry, result, loaded, manager.registerHooks(result, loaded.label));
    } catch (e) {
      const reason = errorMessage(e);
      if (isPending(entry)) logger.warn(`Failed to hook ${entry.target} (${loaded.label}): ${reason}`);
      this.markNotFound(entry, loaded, reason);
    }
    return false;
  }

  // For the hooks that a manager installs itself.
  private laterHooks(entries: LoadedHookEntry[], loaded: LoadedConfig): LaterHooks<Hook[]> {
    return {
      wanted: (i) => entries[i].state !== "removed",
      installed: (i, hooks, hookedCount) => {
        if (entries[i].state === "resolving") entries[i].isSearching = true;
        this.addHooks(entries[i], hooks, loaded, hookedCount);
      },
      onRemoved: (i, cancel) => {
        if (entries[i].state === "removed") cancel();
        else this.lookupCancellations.set(entries[i], [...(this.lookupCancellations.get(entries[i]) ?? []), cancel]);
      },
    };
  }

  private cancelLookups(entry: LoadedHookEntry): void {
    const cancellations = this.lookupCancellations.get(entry);
    if (!cancellations) return;
    this.lookupCancellations.delete(entry);
    for (const cancel of cancellations) {
      try {
        cancel();
      } catch (e) {
        logger.warn(`Failed to stop a lookup: ${String(e)}`);
      }
    }
  }

  private markResolving(entry: LoadedHookEntry): void {
    this.cancelLookups(entry);
    entry.state = "resolving";
  }

  private markWaiting(entries: LoadedHookEntry[], loaded: LoadedConfig): void {
    // Some can have loaded in the meantime.
    const waiting = entries.filter(({ state }) => state === "resolving");
    if (waiting.length === 0) return;
    for (const entry of waiting) {
      entry.state = "waiting";
      this.writeDeclarationRecord(entry, loaded);
    }
    for (const lookup of new Set(waiting.map(({ waitsFor }) => waitsFor))) {
      logger.info(`${lookup} isn't loaded yet. Its hooks are installed when it loads.`);
    }
    this.scheduleProgressReport();
  }

  private markNotFound(entry: LoadedHookEntry, loaded: LoadedConfig, reason?: string): void {
    entry.isSearching = false;
    this.scheduleProgressReport();
    // It keeps the hooks that are installed already, e.g. those of the named class if no subclass is found.
    if (!isPending(entry)) return;
    entry.state = "notFound";
    entry.reason = reason;
    this.writeDeclarationRecord(entry, loaded);
  }

  private addHooks(entry: LoadedHookEntry, hooks: Hook[], loaded: LoadedConfig, hookedCount = hooks.length): void {
    const { manager } = this.kindOf(entry.kind);
    if (entry.state === "removed") {
      manager.unregisterHooks(hooks);
      return;
    }
    entry.hooks = entry.hooks ? [...entry.hooks, ...hooks] : hooks;
    entry.hookedCount = (entry.hookedCount ?? 0) + hookedCount;
    entry.state = "installed";
    // The id of their hook file can have changed while they were installed.
    this.tagHooks(hooks, loaded.label);
    this.writeHookedRecords(entry.kind, hooks);
    this.scheduleRecordableCheck(loaded, manager, hooks);
    this.scheduleProgressReport();
  }

  private removeHooks(entry: LoadedHookEntry, { hookFile }: LoadedConfig): void {
    this.writeRemovedRecords(entry, hookFile);
    if (entry.state === "installed" && entry.hooks) this.kindOf(entry.kind).manager.unregisterHooks(entry.hooks);
    entry.state = "removed";
    this.cancelLookups(entry);
  }

  // Never dropped: the records of the calls that follow refer to it.
  private writeHookRecord(state: HookState, hookFile: string | undefined, kind: HookKind, target: HookTarget, details?: HookStateDetails): void {
    this.eventSender.push(new HookStateEvent(state, hookFile, kind, target, details), true);
  }

  // Of a declaration without a hook.
  private writeDeclarationRecord({ state, kind, declaredTarget, waitsFor, reason }: LoadedHookEntry, { hookFile }: LoadedConfig): void {
    if (state === "waiting") this.writeHookRecord(state, hookFile, kind, declaredTarget, { waitsFor });
    if (state === "notFound") this.writeHookRecord(state, hookFile, kind, declaredTarget, { reason });
  }

  private writeHookedRecords(kind: HookKind, hooks: Hook[]): void {
    for (const hook of hooks) {
      const described = this.announcedHooks.has(hook) ? undefined : this.describeHook(kind, hook);
      if (!described) continue;
      this.announcedHooks.add(hook);
      const { target, reason } = described;
      this.writeHookRecord(reason === undefined ? "hooked" : "skipped", hook.hookFile, kind, target, { reason });
    }
  }

  private writeRemovedRecords(entry: LoadedHookEntry, hookFile: string): void {
    if (entry.state !== "installed") {
      this.writeHookRecord("removed", hookFile, entry.kind, entry.declaredTarget);
      return;
    }
    for (const hook of entry.hooks ?? []) {
      const target = this.announcedHooks.delete(hook) ? this.describeHook(entry.kind, hook)?.target : undefined;
      if (target) this.writeHookRecord("removed", hook.hookFile ?? hookFile, entry.kind, target);
    }
  }

  private describeHook(kind: HookKind, hook: Hook): DescribedHook | undefined {
    const { manager } = this.kindOf(kind);
    const target = manager.hookTarget(hook, this.fridaTypes);
    return target ? { target } : manager.failedHook(hook, this.fridaTypes);
  }

  // Resolves declarations across configs in one pass per kind without installing hooks.
  public async checkFrookyConfigs(inputFrookyConfigs: InputFrookyConfig[], configIds?: string[]): Promise<CheckedHook[]> {
    const results: CheckedHook[] = [];
    for (const hookKind of this.hookKinds) {
      const items: { config: string; target: string; declaration: unknown }[] = [];
      inputFrookyConfigs.forEach((inputFrookyConfig, i) => {
        const config = configIds?.[i] ?? describeConfig(inputFrookyConfig);
        const frookySettings = mergeSettings(DEFAULT_FROOKY_SETTINGS, inputFrookyConfig.settings);
        for (const declaration of normalizeKindHooks(hookKind, inputFrookyConfig, frookySettings, config)) {
          items.push({ config, target: hookKind.describeTarget(declaration), declaration });
        }
      });
      if (items.length === 0) continue;
      const resolutions = await hookKind.manager.resolveHooks(items.map((item) => item.declaration));
      for (let i = 0; i < items.length; i++) {
        const { config, target } = items[i];
        try {
          const result = await resolutions[i];
          if (isWaiting(result)) {
            result.waiting.catch(() => {});
            results.push({ config, target, state: "waiting" });
          } else {
            results.push({ config, target, state: result && result.length > 0 ? "resolved" : "notFound" });
          }
        } catch {
          results.push({ config, target, state: "notFound" });
        }
      }
    }
    return results;
  }

  public reportCrashes(report: (crash: CrashReport) => void): void {
    const lookups = this.hookKinds
      .map(({ manager }) => manager.crashHookLookup())
      .filter((lookup): lookup is CrashHookLookup => lookup !== undefined);
    installCrashReporter(combineCrashHookLookups(lookups), report);
  }

  public reportSelfTermination(report: (termination: SelfTerminationReport, received: () => void) => void): void {
    this.selfTerminationWatch = watchSelfTermination({
      stackTrace: this.stackTrace,
      deliver: (termination, received) => {
        // What is still queued is lost with the process.
        logger.flush();
        this.eventSender.flushNow();
        report(termination, received);
      },
    });
  }

  public addEventToLog(event: HookEvent, hook?: Hook): void {
    const group = openCallGroupOfThread();
    if (group) group.push(event);
    else this.eventSender.push(event);
    if (hook) countRecordedCall(hook);
  }

  public tagHooks(hooks: Hook[], source?: string): void {
    const loaded = this.configLabeled(source);
    if (!loaded) return;
    const hookFilesText = JSON.stringify([loaded.hookFile]);
    for (const hook of hooks) {
      hook.hookFile = loaded.hookFile;
      hook.hookFilesText = hookFilesText;
    }
  }

  // Collects the hooks for a moment, so that a file gets one warning.
  private scheduleRecordableCheck(loaded: LoadedConfig, manager: HookManager<any, any, any>, hooks: Hook[]): void {
    if (!this.unrecordableHooks) return;
    if (this.newlyInstalled.size === 0) setTimeoutOnJsThread(() => this.checkRecordable(), RECORDABLE_CHECK_DELAY_MS);
    const installed = hooks.map((hook) => ({ hook, manager }));
    this.newlyInstalled.set(loaded, [...(this.newlyInstalled.get(loaded) ?? []), ...installed]);
  }

  private checkRecordable(): void {
    const newlyInstalled = [...this.newlyInstalled];
    this.newlyInstalled.clear();
    for (const [{ label }, installed] of newlyInstalled) {
      const unrecordable = new Set(this.unrecordableHooks!(installed.map(({ hook }) => hook)));
      const targets = new Set<string>();
      const recordableTargets = new Set<string>();
      const targetsByReason = new Map<string, Set<string>>();
      for (const { hook, manager } of installed) {
        const target = manager.describeInstalledHook(hook);
        if (target === undefined) continue;
        (unrecordable.has(hook) ? targets : recordableTargets).add(target);
        const reason = this.missedCalls?.(hook);
        if (reason) targetsByReason.set(reason, (targetsByReason.get(reason) ?? new Set()).add(target));
      }
      for (const [reason, missing] of targetsByReason) {
        logger.warn(`Some calls of ${plural(missing.size, "hooked function")} of ${label} aren't recorded (${examplesOf(missing)}): ${reason}.`);
      }
      // Overloads have the same target, and the app may call only one of them.
      for (const target of recordableTargets) targets.delete(target);
      if (targets.size === 0) continue;
      logger.warn(
        `${plural(targets.size, "hooked function")} of ${label} can't record anything (${examplesOf(targets)}). No binary of the app that was prepared with gum-graft calls ${targets.size === 1 ? "it" : "them"} directly, and without a jailbreak frooky can't see other calls. Hook the API that the app uses instead.`,
      );
    }
  }

  public hookProgress(): HookProgress {
    const progress = this.registry.progress();
    for (const { skippedHooks } of this.loadedConfigs.values()) progress.skipped += skippedHooks.size;
    return progress;
  }

  private scheduleProgressReport(): void {
    const reportProgress = this.reportProgress;
    if (!reportProgress || this.progressReportScheduled || this.progressStopped) return;
    this.progressReportScheduled = true;
    // May be called from app threads (e.g. at targetReady).
    setTimeoutOnJsThread(() => {
      if (!this.progressReportScheduled || this.progressStopped) return;
      this.progressReportScheduled = false;
      reportProgress(this.hookProgress());
    }, PROGRESS_INTERVAL_MS);
  }

  public hookStatistics(): HookStatistic[] {
    const rows = this.registry.statistics((kind) => {
      const manager = this.kindOf(kind).manager;
      return {
        describeInstalledHook: (hook) => manager.describeInstalledHook(hook),
        otherHooksOnSameFunction: (hook) => [...manager.otherHooksOnSameFunction(hook), ...(hookedAddresses.hooksOfOtherKindsAt(hook) as Hook[])],
      };
    });
    for (const { configId, skippedHooks } of this.loadedConfigs.values()) {
      for (const { target } of skippedHooks.values()) {
        const name = describeHookTarget(target);
        rows.push({
          config: configLabel(configId),
          target: name,
          declaration: name,
          state: "skipped",
          waitsFor: "",
          overloads: null,
          events: 0,
          filtered: 0,
          alsoHookedBy: [],
        });
      }
    }
    return rows;
  }

  public hookSummary(): HookSummary[] {
    unwoundCalls.endThrown();
    const rows = this.registry.summary((kind, hook) => this.describeHook(kind, hook));
    for (const { hookFile, skippedHooks } of this.loadedConfigs.values()) {
      for (const { kind, target, reason } of skippedHooks.values())
        rows.push({ hookFile, kind, target, state: "skipped", recorded: 0, filtered: 0, reason });
    }
    return rows;
  }

  // The app must not run a replaced method after Frida has freed its code. Also called if the host is gone, e.g. killed.
  public async restoreMethods(): Promise<void> {
    await Promise.all(this.hookKinds.map(({ manager }) => manager.prepareDetach()));
  }

  public async prepareDetach(): Promise<void> {
    this.selfTerminationWatch?.detach();
    await this.restoreMethods();
    unwoundCalls.endThrown();
    setReadiness(ImmediateReadiness);
    logger.flush();
    if (this.progressReportScheduled && this.reportProgress) {
      this.progressReportScheduled = false;
      this.reportProgress(this.hookProgress());
    }
    this.progressStopped = true;
    this.eventSender.stop();
    this.eventSender.flushNow();
  }
}
