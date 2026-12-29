import { exceptionOfText } from "../../../shared/decoders/framework/decodedValue";
import Java from "frida-java-bridge";
import type { AgentContext } from "../../../shared/hook/agentContext";
import type { ResolvedDecoder } from "../../../shared/decoders/framework/decoderChain";
import type { Decodable } from "../../../shared/decoders/framework/decodable";
import type { DecodedException, DecodedArgs, DecodedValue } from "../../../shared/decoders/framework/decodedValue";
import type { JavaHookTarget } from "../../../shared/output/frookyOutput";
import type { ArgMatcher } from "../../../shared/hook/argFilter";
import { countFilteredCall, countUnrecordedCall } from "../../../shared/hook/hook";
import { closeCallGroup, openCallGroup } from "../../../shared/event/callGroup";
import { enterHookCode, guardHookCode, leaveHookCode } from "../../../shared/hook/hookCodeGuard";
import type { LaterHooks, ParamDecoder, Resolution } from "../../../shared/hook/hookManager";
import { HookManager } from "../../../shared/hook/hookManager";
import type { JavaHookDeclaration } from "../../../shared/hook/hookDeclaration";
import { watchLookup } from "../../../shared/hook/watchLookup";
import { runOnJsThread } from "../../../shared/jsThread";
import { logger } from "../../../shared/logger";
import { logTypeName, logTypeNames } from "../../../shared/logTypeName";
import type { HookStackTrace, PlatformStackTrace, UnsafeContext } from "../../../shared/platformStackTrace";
import { needsStackTrace } from "../../../shared/platformStackTrace";
import { errorMessage, fromSource, plural } from "../../../shared/utils";
import { detectUnsafeContext } from "../../../shared/gum/unsafeContext";
import { JavaDecoderResolver } from "../decoders/framework/javaDecoderResolver";
import { javaIdentityHashCode } from "../decoders/helpers/javaValues";
import {
  arrayReference,
  awaitGcInstrumentation,
  countCalls,
  initializeClass,
  installJavaHook,
  repairAccessFlags,
  resolveClassMembers,
  RetiredReplacements,
} from "../javaBridgeWorkarounds";
import { classFactoryOf } from "../javaClassFactories";
import { isInstanceOf, isSameObject, RuntimeClassName } from "../jni";
import { isOverridableMethod, subclassesOverridingBatch } from "../javaSubclasses";
import type { ActiveSameHookCall } from "../../../shared/hook/sameHookCalls";
import { compileNamePattern } from "../../../shared/namePattern";
import { warnObjectSubclasses } from "./javaBlockedMethods";
import type { JavaHook } from "./javaHook";
import { hookedClassName } from "./javaHook";
import { hasMethodInHierarchy, resolveMethodHooks } from "./javaMethodResolver";
import type { MethodObserver } from "./javaClassResolver";
import { JavaClassResolver } from "./javaClassResolver";
import { JavaHookEvent } from "./javaHookEvent";
import { JavaNativeCallerFilter } from "./javaNativeCallerFilter";
import { javaSetValue } from "./javaSetValue";
import { describeSetError, warnValueNotSet } from "../../../shared/hook/setValue";
import type { CallCounts } from "../../../shared/hook/retiredCalls";
import { DETACH_RELEASE_TIMEOUT_MS } from "../../../shared/hook/retiredCalls";
import type { SetValue } from "../../../shared/frookySettings";

// How a returned `this` is decoded, and of which objects.
type ReturnedReceiver = { decoder: ResolvedDecoder<Java.Wrapper>; appliesTo: (object: Java.Wrapper) => boolean };

type InstalledJavaHook = {
  hook: JavaHook;
  target: string;
  inArgDecoders: ParamDecoder<Java.Wrapper>[];
  outArgDecoders: ParamDecoder<Java.Wrapper>[];
  retTypeDecoder?: ResolvedDecoder<Java.Wrapper>;
  returnedReceiver?: ReturnedReceiver;
  matchesReturnFilter?: ArgMatcher;
  needsStackTrace: boolean;
  filtersArgs: boolean;
  // Arguments that `set` replaces, by their index in `inArgDecoders`.
  paramSets: { decoderIndex: number; argIndex: number; set: SetValue }[];
  returnSet?: { set: SetValue };
  // A `set` the declared type can't take is reported once, not on every call.
  reportedSetErrors: Set<string>;
  // Retained JNI global reference to the class of `inheritedBy`, disposed when the hook is removed.
  receiverClass?: Java.Wrapper;
};

type HookedOverload = CallCounts & {
  method: Java.Method;
  target: string;
  hooks: InstalledJavaHook[];
  observers: MethodObserver[];
  barriers: (() => void)[];
  callerFilter?: JavaNativeCallerFilter;
  // Also earlier ones, as a call can still be in their code.
  callerFilters: JavaNativeCallerFilter[];
};

// Those that JavaScript sees and those that C code drops.
function allCallsOf(overload: HookedOverload): CallCounts {
  const sum = (count: keyof CallCounts) => overload.callerFilters.reduce((total, filter) => total + filter[count], overload[count]);
  return {
    get inFlight() {
      return sum("inFlight");
    },
    get finished() {
      return sum("finished");
    },
  };
}

type JavaHookCall = {
  installedHook: InstalledJavaHook;
  logTarget: string;
  stackTrace: HookStackTrace;
  decodedArgs: DecodedArgs;
  decodeMs: number;
  activeSameHook?: ActiveSameHookCall<JavaHook, NativePointer>;
};

type UncheckedHook = { hook: JavaHook; source?: string };

const MAX_SUBCLASS_FAN_OUT = 50;

// The bridge gives a text or an array as a value of JavaScript.
const isSameReference = (instance: Java.Wrapper, value: any): boolean => value?.$h instanceof NativePointer && isSameObject(instance.$h, value.$h);

// The bridge gives an array of objects as a copy of its elements from before the call, so the array itself is read after it.
const afterCall = (arg: any): any => arrayReference(arg) ?? arg;

function buildDexMethodMatcher(declarations: readonly JavaHookDeclaration[]): (dexMethodName: string) => boolean {
  const matchers = declarations.map((declaration) => {
    if (declaration.method === "$init") return (name: string) => name === "<init>";
    if (declaration.method.includes("*")) {
      const pattern = compileNamePattern(declaration.method);
      return (name: string) => name !== "<init>" && pattern.test(name);
    }
    return (name: string) => name === declaration.method;
  });
  return (dexMethodName: string) => matchers.some((matches) => matches(dexMethodName));
}

// An inherited method also runs for the other subclasses of the class that implements it.
function isReceiverOf({ hook, receiverClass }: InstalledJavaHook, instance: Java.Wrapper): boolean {
  if (!receiverClass || isInstanceOf(instance.$h, receiverClass.$h)) return true;
  countFilteredCall(hook);
  return false;
}

const classOfThrown = new RuntimeClassName();

// The bridge throws an error with the text of the exception, and the exception as `$h`.
function exceptionOf(error: unknown): DecodedException {
  const thrown = (error as { $h?: NativePointer }).$h;
  return exceptionOfText(thrown ? classOfThrown.of(thrown) : "Error", errorMessage(error));
}

export class JavaHookManager extends HookManager<JavaHookDeclaration, JavaHook, Java.Wrapper> {
  private readonly classResolver: JavaClassResolver;
  private readonly retiredReplacements: RetiredReplacements;

  constructor(platformStackTrace: PlatformStackTrace, frookyAgent: AgentContext, retiredReplacementIdleMs?: number) {
    super(platformStackTrace, frookyAgent);
    this.retiredReplacements = new RetiredReplacements(retiredReplacementIdleMs);
    this.classResolver = new JavaClassResolver(
      (method, methodName, observer) => this.observe(method, methodName, observer),
      () => Promise.resolve(this.frookyAgent.targetReady),
    );
  }
  // Keyed by ArtMethod handle. frida-java-bridge allows one replacement per Method wrapper, so one dispatcher per
  // overload fans out to all hooks, observers, and barriers and reverts through the same wrapper.
  private readonly hookedOverloads = new Map<string, HookedOverload>();
  private readonly failedHooks = new WeakSet<JavaHook>();
  // Of hooks that name one class, without a pattern or `includeSubclasses`.
  private readonly hooksOfOneClass = new WeakMap<JavaHook, Java.Wrapper>();
  private readonly uncheckedHooks: UncheckedHook[] = [];
  private readonly preparedFactories = new Set<Java.ClassFactory>();
  private readonly preparedClasses = new WeakSet<Java.Wrapper>();
  private detaching = false;

  protected resolveDecoder(decodable: Decodable): ResolvedDecoder<Java.Wrapper> {
    return new JavaDecoderResolver(decodable).resolveDecoder();
  }

  async resolveHooks(
    declarations: JavaHookDeclaration[],
    source?: string,
    laterHooks?: LaterHooks<JavaHook[]>,
  ): Promise<Resolution<JavaHook[] | null>[]> {
    logger.info(
      `Resolving ${plural(declarations.length, "Java hook")} in ${plural(new Set(declarations.map((h) => h.javaClass)).size, "class", "classes")}${fromSource(source)}`,
    );

    const hookIndicesByClass = new Map<string, number[]>();
    declarations.forEach((declaration, i) => {
      const key = `${declaration.javaClass} ${declaration.classLoader ?? ""} ${declaration.includeSubclasses ? "subclasses" : ""}`;
      hookIndicesByClass.set(key, [...(hookIndicesByClass.get(key) ?? []), i]);
    });

    const results: Resolution<JavaHook[] | null>[] = new Array(declarations.length);
    for (const hookIndices of hookIndicesByClass.values()) {
      const { javaClass, classLoader, includeSubclasses = false } = declarations[hookIndices[0]];
      if (includeSubclasses && javaClass === "java.lang.Object") {
        for (const hookIndex of hookIndices) {
          const decl = declarations[hookIndex];
          warnObjectSubclasses(
            decl.method,
            decl.params?.map((param) => param.type),
          );
          results[hookIndex] = null;
        }
        continue;
      }

      const isPattern = javaClass.includes("*");
      const baseClassNames = includeSubclasses ? new Set<string>() : undefined;
      const hookedClassesByIndex = new Map<number, Set<string>>();
      const warnedFanOut = new Set<number>();
      const methodMatcher = includeSubclasses ? buildDexMethodMatcher(hookIndices.map((idx) => declarations[idx])) : undefined;

      const recordFanOut = (index: number, hooks: JavaHook[]) => {
        if (!includeSubclasses || hooks.length === 0) return;
        let classes = hookedClassesByIndex.get(index);
        if (!classes) {
          classes = new Set();
          hookedClassesByIndex.set(index, classes);
        }
        for (const hook of hooks) classes.add(hookedClassName(hook));
        if (classes.size > MAX_SUBCLASS_FAN_OUT && !warnedFanOut.has(index)) {
          warnedFanOut.add(index);
          logger.warn(
            `'${logTypeName(declarations[index].javaClass)}.${declarations[index].method}' with 'includeSubclasses: true' matched ${classes.size} classes so far: hooking many implementations can slow the app down${fromSource(source)}`,
          );
        }
      };

      const resolutions = watchLookup<Java.Wrapper[], JavaHook>({
        indices: hookIndices,
        keepMatching: isPattern || includeSubclasses,
        findNow: () => {
          if (includeSubclasses) return null;
          const wrapper = this.classResolver.findImmediate(javaClass, classLoader);
          return wrapper ? [wrapper] : null;
        },
        hooksFor: (i, javaClasses) => {
          const hooks = resolveMethodHooks(javaClasses, declarations[i], baseClassNames);
          if (hooks) {
            recordFanOut(i, hooks);
            if (!isPattern && !includeSubclasses) for (const hook of hooks) this.hooksOfOneClass.set(hook, javaClasses[0]);
          }
          return hooks;
        },
        keepWaiting: includeSubclasses
          ? (i, javaClasses) => javaClasses.some((cls) => baseClassNames?.has(String(cls.$className)) && hasMethodInHierarchy(cls, declarations[i]))
          : undefined,
        install: (hooks) => this.registerHooks(hooks, source),
        installFirstLate: true,
        laterHooks,
        subscribe: (handlers) => this.classResolver.watch(javaClass, classLoader, handlers, { includeSubclasses, methodMatcher, baseClassNames }),
      });
      hookIndices.forEach((hookIndex, j) => {
        results[hookIndex] = resolutions[j];
      });
    }
    return results;
  }

  // Once the hooks are installed, as this only warns, and compares the classes with every loaded one.
  private checkLater(hook: JavaHook, source?: string): void {
    if (!this.hooksOfOneClass.has(hook)) return;
    this.uncheckedHooks.push({ hook, source });
    if (this.uncheckedHooks.length > 1) return;
    const onError = (e: unknown) => logger.debug(`Couldn't look for subclasses that override a hooked method: ${e}`);
    // Guarded, as a hook file may hook what the check calls.
    runOnJsThread(guardHookCode(() => this.warnAboutOverridingSubclasses(this.uncheckedHooks.splice(0)), onError));
  }

  private warnAboutOverridingSubclasses(unchecked: readonly UncheckedHook[]): void {
    const byClass = new Map<Java.Wrapper, UncheckedHook[]>();
    for (const entry of unchecked) {
      const { hook } = entry;
      if (!this.installedHook(hook) || hook.inheritedBy || hook.methodName === "$init" || !isOverridableMethod(hook.method)) continue;
      const baseClass = this.hooksOfOneClass.get(hook)!;
      byClass.set(baseClass, [...(byClass.get(baseClass) ?? []), entry]);
    }
    if (byClass.size === 0) return;

    const entries = [...byClass].map(([baseClass, hooks]) => ({ baseClass, hooks, methods: hooks.map(({ hook }) => hook.method) }));
    const overridingBatch = subclassesOverridingBatch(entries);
    for (const [entryIdx, { baseClass, hooks }] of entries.entries()) {
      const className = logTypeName(baseClass.$className);
      for (const [hookIdx, { hook, source }] of hooks.entries()) {
        const overriding = overridingBatch[entryIdx][hookIdx];
        if (overriding.length === 0) continue;
        const examples = overriding.slice(0, 3).map(logTypeName).join(", ") + (overriding.length > 3 ? ", ..." : "");
        const paramList = logTypeNames(hook.method.argumentTypes.map((t) => t.className ?? t.name));
        logger.warn(
          `${plural(overriding.length, "loaded subclass", "loaded subclasses")} of ${className} ${overriding.length === 1 ? "overrides" : "override"} ${className}.${hook.methodName}(${paramList}) (${examples}), so their calls aren't recorded: set 'includeSubclasses: true' on the collection to hook them too${fromSource(source)}`,
        );
      }
    }
  }

  observe(method: Java.Method, methodName: string, observer: MethodObserver): void {
    const overload = this.hookedOverload(method, `${logTypeName(method.holder.$className)}.${methodName}`);
    overload.observers = [...overload.observers, observer];
    this.updateCallerFilter(overload);
  }

  holdBack(method: Java.Method, methodName: string, wait: () => void): () => void {
    const key = method.handle.toString();
    const overload = this.hookedOverload(method, `${logTypeName(method.holder.$className)}.${methodName}`);
    overload.barriers = [...overload.barriers, wait];
    this.updateCallerFilter(overload);
    return () => {
      if (this.hookedOverloads.get(key) !== overload) return;
      overload.barriers = overload.barriers.filter((barrier) => barrier !== wait);
      this.updateCallerFilter(overload);
      this.revertUnused(new Set([key]));
    };
  }

  private hookedOverload(method: Java.Method, target: string): HookedOverload {
    const key = method.handle.toString();
    let overload = this.hookedOverloads.get(key);
    if (!overload) {
      if (this.detaching) throw new Error("frooky is detaching");
      this.prepareFactory(method.holder);
      awaitGcInstrumentation();
      initializeClass(method);
      const newOverload: HookedOverload = { method, target, hooks: [], observers: [], barriers: [], callerFilters: [], inFlight: 0, finished: 0 };
      if (newOverload.method.implementation !== null) {
        logger.warn(`${target} is already hooked (e.g. by a -l script): frooky's hook replaces the existing one, which no longer runs`);
      }
      installJavaHook(newOverload.method, this.createDispatcher(newOverload));
      repairAccessFlags(newOverload.method, target);
      overload = newOverload;
      this.hookedOverloads.set(key, overload);
    }
    return overload;
  }

  private prepareFactory(javaClass: Java.Wrapper): void {
    // Once per class, as each call creates global references that the bridge only frees later, see declaredMethodNames().
    if (this.preparedClasses.has(javaClass)) return;
    const factory = classFactoryOf(javaClass.class.getClassLoader());
    if (!this.preparedFactories.has(factory)) {
      resolveClassMembers(factory);
      this.preparedFactories.add(factory);
    }
    this.preparedClasses.add(javaClass);
  }

  protected installHooks(hooks: JavaHook[], source?: string): number {
    let countSuccessfulHooks = 0;

    for (const hook of hooks) {
      if (this.installedHook(hook)) {
        countSuccessfulHooks++;
        continue;
      }
      if (this.failedHooks.has(hook)) continue;
      const target = `${logTypeName(hookedClassName(hook))}.${hook.methodName}`;
      let installedHook: InstalledJavaHook;
      let overload: HookedOverload;
      try {
        installedHook = this.prepareHook(hook, target);
        overload = this.hookedOverload(hook.method, `${logTypeName(hook.method.holder.$className)}.${hook.methodName}`);
      } catch (e) {
        this.failedHooks.add(hook);
        logger.warn(`Failed to hook ${target}: ${e}`);
        continue;
      }
      // Copy-on-write so an in-flight call finishes with the hooks it started with.
      overload.hooks = [...overload.hooks, installedHook];
      this.updateCallerFilter(overload);
      hook.sameHookCalls?.addHook();
      logger.info(`Hooked ${target}(${logTypeNames(hook.method.argumentTypes.map((t) => t.className ?? t.name))})${fromSource(source)}`);
      const { callerFilter } = hook.hookSettings;
      if (callerFilter) {
        logger.debug(`Caller filter on ${target}: records calls by their Java callers: ${JSON.stringify(callerFilter)}`);
      }
      this.checkLater(hook, source);
      countSuccessfulHooks++;
    }
    return countSuccessfulHooks;
  }

  // Lets C code drop the calls that no hook records, if this only depends on the callers.
  private updateCallerFilter(overload: HookedOverload): void {
    this.removeCallerFilter(overload);
    const { hooks, observers, barriers } = overload;
    if (hooks.length === 0 || observers.length > 0 || barriers.length > 0) return;
    const filters = hooks.flatMap(({ hook, receiverClass }) =>
      hook.hookSettings.callerFilter && !receiverClass ? [hook.hookSettings.callerFilter] : [],
    );
    if (filters.length !== hooks.length) return;
    try {
      const callerFilter = JavaNativeCallerFilter.create(overload.method, filters);
      if (!callerFilter) return;
      // Its JNI calls let other threads run JavaScript, and one of them may have changed the hooks and called this too.
      if (overload.hooks !== hooks || overload.observers !== observers || overload.barriers !== barriers || overload.callerFilter) {
        callerFilter.release();
        return;
      }
      callerFilter.attach();
      overload.callerFilter = callerFilter;
      overload.callerFilters.push(callerFilter);
      for (const { hook } of hooks) {
        // Calls can still be in the code of the earlier one.
        const earlierCalls = hook.nativeFilteredCalls;
        hook.nativeFilteredCalls = () => (earlierCalls?.() ?? 0) + callerFilter.filteredCalls;
      }
      logger.debug(`Caller filter on ${overload.target}: checked in native code`);
    } catch (e) {
      logger.debug(`Caller filter on ${overload.target}: checked in JS, as the native one failed: ${e}`);
    }
  }

  private removeCallerFilter(overload: HookedOverload): void {
    const { callerFilter } = overload;
    if (!callerFilter) return;
    callerFilter.detach();
    overload.callerFilter = undefined;
    this.retiredReplacements.releaseWhenIdle(callerFilter, () => callerFilter.release());
  }

  describeInstalledHook(hook: JavaHook): string | undefined {
    return this.installedHook(hook)?.target;
  }

  protected override targetOf(hook: JavaHook, fridaTypes: boolean): JavaHookTarget {
    return JavaHookEvent.targetOf(hook, fridaTypes);
  }

  otherHooksOnSameFunction(hook: JavaHook): JavaHook[] {
    const overload = this.hookedOverloads.get(hook.method.handle.toString());
    return overload ? overload.hooks.map((installedHook) => installedHook.hook).filter((other) => other !== hook) : [];
  }

  private installedHook(hook: JavaHook): InstalledJavaHook | undefined {
    return this.hookedOverloads.get(hook.method.handle.toString())?.hooks.find((installedHook) => installedHook.hook === hook);
  }

  unregisterHooks(hooks: JavaHook[]): void {
    const toRevert = new Set<string>();
    for (const hook of hooks) {
      this.failedHooks.delete(hook);
      const key = hook.method.handle.toString();
      const overload = this.hookedOverloads.get(key);
      const installedHook = overload?.hooks.find((installed) => installed.hook === hook);
      if (!overload || !installedHook) continue;

      overload.hooks = overload.hooks.filter((installed) => installed !== installedHook);
      this.updateCallerFilter(overload);
      installedHook.hook.sameHookCalls?.removeHook();
      this.releaseReceiverClass(overload, installedHook);
      toRevert.add(key);
    }
    this.revertUnused(toRevert);
  }

  // Revert in LIFO order so methods sharing an ART trampoline unwind cleanly.
  private revertUnused(keys: Set<string>): void {
    for (const key of [...this.hookedOverloads.keys()].reverse()) {
      if (!keys.has(key)) continue;
      const overload = this.hookedOverloads.get(key)!;
      if (overload.hooks.length > 0 || overload.observers.length > 0 || overload.barriers.length > 0) continue;
      try {
        this.retiredReplacements.revert(overload.method, allCallsOf(overload));
      } catch (e) {
        logger.warn(`Failed to unhook ${overload.target}: ${e}`);
        continue;
      }
      this.hookedOverloads.delete(key);
    }
  }

  // Defer disposal until in-flight calls that may still check receiverClass finish.
  private releaseReceiverClass(overload: HookedOverload, installedHook: InstalledJavaHook): void {
    const { receiverClass } = installedHook;
    if (receiverClass) this.retiredReplacements.releaseWhenIdle(overload, () => receiverClass.$dispose());
  }

  override async prepareDetach(): Promise<void> {
    this.detaching = true;
    this.uncheckedHooks.length = 0;
    // Revert in LIFO order so shared ART trampolines unwind cleanly.
    for (const overload of [...this.hookedOverloads.values()].reverse()) {
      this.removeCallerFilter(overload);
      try {
        this.retiredReplacements.revert(overload.method, allCallsOf(overload));
      } catch (e) {
        logger.warn(`Failed to unhook ${overload.target}: ${e}`);
      }
      for (const installedHook of overload.hooks) {
        installedHook.hook.sameHookCalls?.removeHook();
        this.releaseReceiverClass(overload, installedHook);
      }
    }
    this.hookedOverloads.clear();
    if (!(await this.retiredReplacements.whenReleased(DETACH_RELEASE_TIMEOUT_MS))) {
      logger.warn(
        `${plural(this.retiredReplacements.size, "unhooked Java method")} still in use after ${DETACH_RELEASE_TIMEOUT_MS} ms, the app may crash when frooky detaches`,
      );
    }
  }

  private prepareHook(hook: JavaHook, target: string): InstalledJavaHook {
    const argDecoders = this.resolveArgDecoders(hook.params, hook.returns);
    const retTypeDecoder = hook.returns ? this.resolveRetTypeDecoder(hook.returns) : undefined;
    const matchesReturnFilter = this.compileReturnFilter(hook.returns?.settings, retTypeDecoder, hook.returns?.type === "void");
    if (hook.inheritedBy) this.prepareFactory(hook.inheritedBy);
    const outOnlySets = (hook.params ?? []).filter((param) => param.direction === "out" && param.settings.set !== undefined);
    for (const param of outOnlySets) {
      logger.warn(
        `${target}: 'set' on the parameter '${logTypeName(param.type)}${param.name ? ` ${param.name}` : ""}' has no effect with 'direction: out', because Java passes references by value. Use the default 'direction: in'.`,
      );
    }
    const paramSets = argDecoders.in.flatMap((argDecoder, decoderIndex) => {
      const set = (hook.params ?? [])[argDecoder.argIndex]?.settings.set;
      return set === undefined ? [] : [{ decoderIndex, argIndex: argDecoder.argIndex, set }];
    });
    return {
      hook,
      target,
      inArgDecoders: argDecoders.in,
      outArgDecoders: argDecoders.out,
      retTypeDecoder,
      returnedReceiver: this.resolveReturnedReceiver(hook),
      matchesReturnFilter,
      paramSets,
      ...(hook.returns?.settings.set !== undefined && { returnSet: { set: hook.returns.settings.set } }),
      reportedSetErrors: new Set<string>(),
      needsStackTrace: needsStackTrace(hook.hookSettings) || hook.hookSettings.callerFilter !== null,
      filtersArgs: argDecoders.in.some(({ matchesArgFilter }) => matchesArgFilter !== undefined),
      receiverClass: hook.inheritedBy ? Java.retain(hook.inheritedBy.class) : undefined,
    };
  }

  // A builder or an editor returns itself, and the arguments already show what the call changed.
  private resolveReturnedReceiver({ methodType, returns }: JavaHook): ReturnedReceiver | undefined {
    if (methodType !== "instance" || !returns) return undefined;
    const { decoder, returnFilter, set } = returns.settings;
    if (decoder || returnFilter || set !== undefined) return undefined;
    const appliesTo = new JavaDecoderResolver(returns).decodesMembersByDefault();
    if (!appliesTo) return undefined;
    return { decoder: this.resolveDecoder({ ...returns, origin: "registry", settings: { ...returns.settings, decoder: "objectId" } }), appliesTo };
  }

  private createDispatcher(overload: HookedOverload): Java.MethodImplementation {
    const hookManager = this;
    return countCalls(overload, function (this: Java.Wrapper, ...args: Java.Wrapper[]) {
      return hookManager.dispatch(overload, this, args);
    });
  }

  private dispatch(overload: HookedOverload, instance: Java.Wrapper, args: Java.Wrapper[]): any {
    for (const wait of overload.barriers) wait();
    const enterTid = enterHookCode();
    if (enterTid === undefined) {
      for (const installedHook of overload.hooks) {
        if (isReceiverOf(installedHook, instance)) countUnrecordedCall(installedHook.hook);
      }
      const returnValue = overload.method.apply(instance, args);
      this.runObservers(overload, instance, args, returnValue);
      return returnValue;
    }
    const calls: JavaHookCall[] = [];
    let returnValue;
    try {
      try {
        let unsafeContext: UnsafeContext | undefined | null = null;
        const detectUnsafe = () => (unsafeContext === null ? (unsafeContext = detectUnsafeContext()) : unsafeContext);
        for (const installedHook of overload.hooks) {
          const call = this.enterHook(installedHook, instance, args, detectUnsafe, enterTid);
          if (call) calls.push(call);
        }
        // After the filters, so that a call the hook doesn't record isn't changed either.
        for (const call of calls) this.applyParamSets(call, overload, args);
      } finally {
        leaveHookCode(enterTid);
      }

      try {
        returnValue = overload.method.apply(instance, args);
      } catch (e) {
        const throwTid = calls.length > 0 ? enterHookCode() : undefined;
        if (throwTid !== undefined) {
          const grouped = calls.length > 1 && openCallGroup(throwTid);
          try {
            for (const call of calls) this.leaveHook(call, instance, args, undefined, overload, exceptionOf(e));
          } finally {
            if (grouped) closeCallGroup(throwTid);
            leaveHookCode(throwTid);
          }
        }
        throw e;
      }
    } finally {
      for (const call of calls) {
        if (call.activeSameHook) call.installedHook.hook.sameHookCalls?.leave(call.activeSameHook);
      }
    }

    if (calls.length === 0 && overload.observers.length === 0) return returnValue;
    const leaveTid = enterHookCode();
    if (leaveTid === undefined) return returnValue;
    let setReturnValue: { value: any } | undefined;
    const grouped = calls.length > 1 && openCallGroup(leaveTid);
    try {
      this.runObservers(overload, instance, args, returnValue);
      for (const call of calls) {
        // Every hook records the value the method returned; the app gets the one of the last hook that sets it.
        setReturnValue = this.leaveHook(call, instance, args, returnValue, overload) ?? setReturnValue;
      }
    } finally {
      if (grouped) closeCallGroup(leaveTid);
      leaveHookCode(leaveTid);
    }
    return setReturnValue ? setReturnValue.value : returnValue;
  }

  private runObservers(overload: HookedOverload, instance: Java.Wrapper, args: Java.Wrapper[], returnValue: any): void {
    for (const observer of overload.observers) {
      try {
        observer(instance, args, returnValue);
      } catch (e) {
        logger.error(`Error in an observer of ${overload.target}: ${e}`);
      }
    }
  }

  private enterHook(
    installedHook: InstalledJavaHook,
    instance: Java.Wrapper,
    args: Java.Wrapper[],
    detectUnsafe: () => UnsafeContext | undefined,
    enterTid: number,
  ): JavaHookCall | null {
    const { hook, target, inArgDecoders } = installedHook;
    if (!isReceiverOf(installedHook, instance)) return null;
    const { sameHookCalls } = hook;
    const isInstance = hook.methodType === "instance";
    if (sameHookCalls?.canDelegate && sameHookCalls.isSuppressed(enterTid, hook, isInstance ? instance.$h : undefined)) {
      countFilteredCall(hook);
      return null;
    }
    const logTarget = this.callLogTarget(target);
    let filteredArgs: (DecodedValue | undefined)[] | undefined;
    let decodeMs = 0;
    // Before the callerFilter, which reads the whole Java stack.
    if (installedHook.filtersArgs) {
      const decodeStart = Date.now();
      try {
        filteredArgs = this.decodeFilteredArgs(args, inArgDecoders, logTarget);
      } catch (e) {
        this.reportHookError(hook, e, `Decoder error during 'onEnter' argument decoding of ${target}`);
        return null;
      }
      decodeMs = Date.now() - decodeStart;
    }
    let stackTrace: HookStackTrace;
    try {
      const unsafeContext = installedHook.needsStackTrace ? detectUnsafe() : undefined;
      stackTrace = this.stackTrace.build(hook.hookSettings, { unsafeContext, isJavaHook: true });
    } catch (e) {
      this.reportHookError(hook, e, `Failed to build the stack trace of ${target}`);
      return null;
    }

    const decodedArgs: DecodedArgs = { in: [], out: [] };
    const decodeStart = Date.now();
    if (inArgDecoders.length > 0) {
      try {
        decodedArgs.in = this.decodeArgs(args, inArgDecoders, logTarget, undefined, filteredArgs);
      } catch (e) {
        this.reportHookError(hook, e, `Decoder error during 'onEnter' argument decoding of ${target}`);
        return null;
      }
    }
    const activeSameHook = sameHookCalls?.enter(enterTid, hook, isInstance ? instance.$h : undefined);
    return { installedHook, logTarget, stackTrace, decodedArgs, decodeMs: decodeMs + Date.now() - decodeStart, activeSameHook };
  }

  // Builds the value of a `set` and reports a type that frooky can't build once per hook.
  private buildSetValue(installedHook: InstalledJavaHook, javaType: Java.Type, set: SetValue, what: string): { value: any } | undefined {
    try {
      return { value: javaSetValue(javaType, set) };
    } catch (e) {
      const message = describeSetError(e);
      const key = `${what}: ${message}`;
      if (!installedHook.reportedSetErrors.has(key)) {
        installedHook.reportedSetErrors.add(key);
        warnValueNotSet(installedHook.target, what, message);
      }
      return undefined;
    }
  }

  private applyParamSets(call: JavaHookCall, overload: HookedOverload, args: Java.Wrapper[]): void {
    const { installedHook } = call;
    for (const { decoderIndex, argIndex, set } of installedHook.paramSets) {
      const javaType = overload.method.argumentTypes[argIndex];
      if (javaType === undefined) continue;
      const built = this.buildSetValue(installedHook, javaType, set, `'set' of the parameter #${argIndex}`);
      if (!built) continue;
      args[argIndex] = built.value;
      const decoded = call.decodedArgs.in?.[decoderIndex];
      if (decoded === undefined) continue;
      const { decoder } = installedHook.inArgDecoders[decoderIndex];
      const what = `${call.logTarget} param #${argIndex}`;
      call.decodedArgs.in![decoderIndex] = this.withDecodedSetValue(decoded, () => this.decodeValue(decoder, built.value, what), what);
    }
  }

  private leaveHook(
    call: JavaHookCall,
    instance: Java.Wrapper,
    args: Java.Wrapper[],
    returnValue: any,
    overload?: HookedOverload,
    exception?: DecodedException,
  ): { value: any } | undefined {
    const { hook, target, outArgDecoders, retTypeDecoder, returnedReceiver, matchesReturnFilter } = call.installedHook;
    const { decodedArgs, logTarget } = call;
    if (exception !== undefined) {
      if (matchesReturnFilter) {
        countFilteredCall(hook);
        return undefined;
      }
      const outStart = Date.now();
      try {
        decodedArgs.out = this.decodeArgs(args.map(afterCall), outArgDecoders, logTarget);
      } catch (e) {
        this.reportHookError(hook, e, `Decoder error during 'onLeave' argument decoding of ${target}`);
        return undefined;
      }
      const objectId = hook.methodType === "instance" ? javaIdentityHashCode(instance) : undefined;
      const event = new JavaHookEvent(hook, objectId, decodedArgs, undefined, call.stackTrace, exception);
      this.frookyAgent.addEventToLog(event, hook, call.decodeMs + Date.now() - outStart);
      return undefined;
    }
    const decodeStart = Date.now();
    // Before the 'out' parameters, as its filter can drop the call.
    let decodedRetValue: DecodedValue | undefined;
    if (retTypeDecoder) {
      try {
        const isReceiver = returnedReceiver && isSameReference(instance, returnValue) && returnedReceiver.appliesTo(returnValue);
        const decoder = isReceiver ? returnedReceiver.decoder : retTypeDecoder;
        decodedRetValue = this.decodeReturnValue(decoder, returnValue, logTarget, matchesReturnFilter);
      } catch (e) {
        this.reportHookError(hook, e, `Decoder error during return value decoding of ${target}`);
        return undefined;
      }
    }

    if (outArgDecoders.length > 0) {
      try {
        decodedArgs.out = this.decodeArgs(args.map(afterCall), outArgDecoders, logTarget, returnValue);
      } catch (e) {
        this.reportHookError(hook, e, `Decoder error during 'onLeave' argument decoding of ${target}`);
        return undefined;
      }
    }

    let setReturnValue: { value: any } | undefined;
    const { returnSet } = call.installedHook;
    if (returnSet && overload) {
      setReturnValue = this.buildSetValue(call.installedHook, overload.method.returnType, returnSet.set, "'set' of the return value");
      if (setReturnValue && decodedRetValue && retTypeDecoder) {
        const { value } = setReturnValue;
        const what = this.returnValueTarget(logTarget);
        decodedRetValue = this.withDecodedSetValue(decodedRetValue, () => this.decodeValue(retTypeDecoder, value, what), what);
      }
    }
    const decodeMs = call.decodeMs + Date.now() - decodeStart;

    const objectId = hook.methodType === "instance" ? javaIdentityHashCode(instance) : undefined;
    this.frookyAgent.addEventToLog(new JavaHookEvent(hook, objectId, decodedArgs, decodedRetValue, call.stackTrace), hook, decodeMs);
    return setReturnValue;
  }
}
