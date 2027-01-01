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
import { enterHookCode, leaveHookCode } from "../../../shared/hook/hookCodeGuard";
import type { LaterHooks, ParamDecoder, Resolution } from "../../../shared/hook/hookManager";
import { HookManager } from "../../../shared/hook/hookManager";
import type { JavaHookDeclaration } from "../../../shared/hook/hookDeclaration";
import { warnAboutManyHooks } from "../../../shared/hook/manyHooks";
import { watchLookup } from "../../../shared/hook/watchLookup";
import { logger } from "../../../shared/logger";
import { logTypeName, logTypeNames } from "../../../shared/logTypeName";
import type { HookStackTrace, PlatformStackTrace, UnsafeContext } from "../../../shared/platformStackTrace";
import { needsStackTrace } from "../../../shared/platformStackTrace";
import { compileClassPattern } from "../../../shared/namePattern";
import { errorMessage, fromSource, plural } from "../../../shared/utils";
import { detectUnsafeContext } from "../../../shared/gum/unsafeContext";
import { JavaDecoderResolver } from "../decoders/framework/javaDecoderResolver";
import { javaIdentityHashCode } from "../decoders/helpers/javaValues";
import { prepareJavaHooks } from "../artChecks";
import {
  arrayReference,
  countCalls,
  initializeClass,
  installJavaHook,
  originalOf,
  repairAccessFlags,
  resolveClassMembers,
  RetiredReplacements,
} from "../javaBridgeWorkarounds";
import { classReferenceOf, isFinalClass } from "../javaTypes";
import { isInstanceOf, isSameObject, RuntimeClassName } from "../jni";
import type { ActiveSameHookCall } from "../../../shared/hook/sameHookCalls";
import type { JavaHook } from "./javaHook";
import { hookedClassName } from "./javaHook";
import { needsSubtypes, resolveMethodHooks } from "./javaMethodResolver";
import { withCompiledNames } from "../../kotlin/kotlinMethods";
import type { FoundClasses, MethodObserver } from "./javaClassResolver";
import { JavaClassResolver } from "./javaClassResolver";
import { JavaHookEvent } from "./javaHookEvent";
import { JavaNativeFilter } from "./javaNativeFilter";
import type { ContinuationClass, SuspendedCall } from "../../kotlin/kotlinSuspendedCalls";
import {
  continuationClassOf,
  failureOf,
  isResumed,
  isSuspendedMarker,
  isSuspendFunction,
  SUSPENDED_VALUE,
  SuspendedCalls,
} from "../../kotlin/kotlinSuspendedCalls";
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
  className: string;
  // Whether the object can have another class than `className`.
  namesReceiver: boolean;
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
  // JNI global references to the classes of `inheritedBy`.
  receiverClasses?: readonly NativePointer[];
  // Of a class pattern, by the class of the object.
  matchedClasses: Map<string, string>;
};

type HookedOverload = CallCounts & {
  method: Java.Method;
  callOriginal: (instance: Java.Wrapper, args: Java.Wrapper[]) => any;
  isSuspendFunction: boolean;
  // Whether it continues coroutines with the results of hooked `suspend` functions.
  resumesCalls: boolean;
  target: string;
  hooks: InstalledJavaHook[];
  observers: MethodObserver[];
  barriers: (() => void)[];
  nativeFilter?: JavaNativeFilter;
  // Also earlier ones, as a call can still be in their code.
  nativeFilters: JavaNativeFilter[];
};

// Those that JavaScript sees and those that C code drops.
function allCallsOf(overload: HookedOverload): CallCounts {
  const sum = (count: keyof CallCounts) => overload.nativeFilters.reduce((total, filter) => total + filter[count], overload[count]);
  return {
    get inFlight() {
      return sum("inFlight");
    },
    get finished() {
      return sum("finished");
    },
  };
}

// What an event says about the object of a call.
type Receiver = { objectId?: string; matchedClass?: string; objectClass?: string };

type JavaHookCall = {
  installedHook: InstalledJavaHook;
  // Only for a `suspend` function, as its object can be gone when the result comes.
  receiver?: Receiver;
  logTarget: string;
  stackTrace: HookStackTrace;
  decodedArgs: DecodedArgs;
  activeSameHook?: ActiveSameHookCall<JavaHook, NativePointer>;
};

// The hooks that record one call of a `suspend` function.
type JavaSuspendedCalls = { calls: JavaHookCall[]; overload: HookedOverload; args: () => any[] };

// The bridge gives a text or an array as a value of JavaScript.
const isSameReference = (instance: Java.Wrapper, value: any): boolean => value?.$h instanceof NativePointer && isSameObject(instance.$h, value.$h);

// The bridge gives an array of objects as a copy of its elements from before the call, so the array itself is read after it.
const afterCall = (arg: any): any => arrayReference(arg) ?? arg;

// To read the arguments when the call is over on this thread.
function keepArgs(args: any[]): () => any[] {
  const kept = args.map((arg) => {
    const array = Array.isArray(arg) ? (arg as { $w?: Java.Wrapper }).$w : undefined;
    if (array) return { array: Java.retain(array) };
    return { value: arg?.$h instanceof NativePointer ? Java.retain(arg) : arg };
  });
  return () => kept.map(({ array, value }) => array?.$h ?? value);
}

// An inherited method also runs for the other subclasses of the class that implements it.
function isReceiverOf({ hook, receiverClasses }: InstalledJavaHook, instance: Java.Wrapper): boolean {
  if (!receiverClasses || receiverClasses.some((classRef) => isInstanceOf(instance.$h, classRef))) return true;
  countFilteredCall(hook);
  return false;
}

const MAX_HOOKING_WAIT_MS = 1000;

const classOfThrown = new RuntimeClassName();
const classOfReceiver = new RuntimeClassName();

// The name that the pattern of the hook file matches: the object can also belong to a subclass that it doesn't match.
function matchedClassOf(
  { hook, receiverClasses = [], matchedClasses }: InstalledJavaHook,
  instance: Java.Wrapper,
  className: string,
): string | undefined {
  const { classPattern, inheritedBy = [] } = hook;
  if (!classPattern) return undefined;
  let matched = matchedClasses.get(className);
  if (matched === undefined) {
    matched = compileClassPattern(classPattern).test(className)
      ? className
      : String(inheritedBy[receiverClasses.findIndex((classRef) => isInstanceOf(instance.$h, classRef))].$className);
    matchedClasses.set(className, matched);
  }
  return matched;
}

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
  // The keys of those that other threads are hooking right now.
  private readonly hooking = new Set<string>();
  private readonly suspendedCalls = new SuspendedCalls<JavaSuspendedCalls>();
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
      const key = `${declaration.javaClass} ${declaration.classLoader ?? ""}`;
      hookIndicesByClass.set(key, [...(hookIndicesByClass.get(key) ?? []), i]);
    });

    const results: Resolution<JavaHook[] | null>[] = new Array(declarations.length);
    const install = (hooks: JavaHook[]) => this.registerHooks(hooks, source);
    for (const hookIndices of hookIndicesByClass.values()) {
      const { javaClass, classLoader } = declarations[hookIndices[0]];
      const knownType = this.classResolver.findImmediate(javaClass, classLoader) ?? undefined;
      const ownHooks = new Map<number, JavaHook[]>();
      const searched: number[] = [];
      for (const i of hookIndices) {
        const hooks = knownType ? this.hooksFor(declarations[i], { types: [knownType], subtypes: [], allTypes: [knownType] }, source) : null;
        if (knownType && !needsSubtypes(knownType, declarations[i])) {
          results[i] = hooks;
          continue;
        }
        searched.push(i);
        if (!hooks) continue;
        ownHooks.set(i, hooks);
        // Now, as Android can call them before the app is loaded, and with it the implementations of the other overloads.
        laterHooks?.installed(i, hooks, install(hooks));
      }
      if (searched.length === 0) continue;

      const unimplemented = new Set<number>();
      const resolutions = watchLookup<FoundClasses, JavaHook>({
        indices: searched,
        keepMatching: () => true,
        findNow: () => null,
        hooksFor: (i, found) => {
          const hooks = this.hooksFor(declarations[i], found, source);
          const own = laterHooks ? undefined : ownHooks.get(i);
          return own ? [...own, ...(hooks ?? [])] : hooks;
        },
        keepWaiting: (i, { allTypes }) => {
          if (ownHooks.has(i) || !allTypes.some((type) => needsSubtypes(type, declarations[i]))) return false;
          unimplemented.add(i);
          return true;
        },
        waitsFor: (i) => (unimplemented.has(i) ? `An implementation of '${logTypeName(javaClass)}.${declarations[i].method}'` : undefined),
        install,
        installFirstLate: true,
        laterHooks,
        subscribe: (handlers) =>
          this.classResolver.watch(
            {
              javaClass,
              classLoader,
              knownType,
              methodNames: searched.flatMap((i) => withCompiledNames(declarations[i].method)),
              needsSubtypes: (type) => searched.some((i) => needsSubtypes(type, declarations[i])),
            },
            handlers,
          ),
      });
      searched.forEach((hookIndex, j) => {
        results[hookIndex] = resolutions[j];
      });
    }
    return results;
  }

  private hooksFor(declaration: JavaHookDeclaration, found: FoundClasses, source?: string): JavaHook[] | null {
    const hooks = resolveMethodHooks(found, declaration);
    if (hooks) this.countHooks(declaration, found, hooks, source);
    return hooks;
  }

  private countHooks(declaration: JavaHookDeclaration, { allTypes }: FoundClasses, hooks: readonly JavaHook[], source?: string): void {
    const typeNames = new Set(allTypes.map(({ $className }) => String($className)));
    const inherited = hooks.filter(({ inheritedBy }) => inheritedBy).length;
    const own = hooks.filter(({ inheritedBy, method }) => !inheritedBy && typeNames.has(String(method.holder.$className))).length;
    warnAboutManyHooks(
      declaration,
      `${logTypeName(declaration.javaClass)}.${declaration.method}`,
      { hooks: hooks.length, inherited, overriding: hooks.length - inherited - own },
      "to hook only the classes of the app, name its package, e.g. 'javaClass: com.example.**'",
      source,
    );
  }

  observe(method: Java.Method, methodName: string, observer: MethodObserver): void {
    const overload = this.hookedOverload(method, `${logTypeName(method.holder.$className)}.${methodName}`);
    overload.observers = [...overload.observers, observer];
    this.updateNativeFilter(overload);
  }

  holdBack(method: Java.Method, methodName: string, wait: () => void): () => void {
    const key = method.handle.toString();
    const overload = this.hookedOverload(method, `${logTypeName(method.holder.$className)}.${methodName}`);
    overload.barriers = [...overload.barriers, wait];
    this.updateNativeFilter(overload);
    return () => {
      if (this.hookedOverloads.get(key) !== overload) return;
      overload.barriers = overload.barriers.filter((barrier) => barrier !== wait);
      this.updateNativeFilter(overload);
      this.revertUnused(new Set([key]));
    };
  }

  private hookedOverload(method: Java.Method, target: string): HookedOverload {
    const key = method.handle.toString();
    for (let i = 0; this.hooking.has(key); i++) {
      if (i === MAX_HOOKING_WAIT_MS) throw new Error("another thread is still installing a hook on it");
      Thread.sleep(0.001);
    }
    const known = this.hookedOverloads.get(key);
    if (known) return known;
    if (this.detaching) throw new Error("frooky is detaching");
    this.hooking.add(key);
    try {
      const overload = this.hookOverload(method, target);
      this.hookedOverloads.set(key, overload);
      return overload;
    } finally {
      this.hooking.delete(key);
    }
  }

  private hookOverload(method: Java.Method, target: string): HookedOverload {
    resolveClassMembers(method.holder);
    prepareJavaHooks();
    initializeClass(method);
    const overload: HookedOverload = {
      method,
      callOriginal: originalOf(method),
      isSuspendFunction: isSuspendFunction(method),
      resumesCalls: false,
      target,
      hooks: [],
      observers: [],
      barriers: [],
      nativeFilters: [],
      inFlight: 0,
      finished: 0,
    };
    if (method.implementation !== null) {
      logger.warn(`${target} is already hooked (e.g. by a -l script): frooky's hook replaces the existing one, which no longer runs`);
    }
    installJavaHook(method, this.createDispatcher(overload));
    repairAccessFlags(method, target);
    return overload;
  }

  protected installHooks(hooks: JavaHook[], source?: string): number {
    let countSuccessfulHooks = 0;
    const changedOverloads = new Set<HookedOverload>();

    for (const hook of hooks) {
      if (this.installedHook(hook)) {
        countSuccessfulHooks++;
        continue;
      }
      if (this.hasFailed(hook)) continue;
      const target = `${logTypeName(hookedClassName(hook))}.${hook.methodName}`;
      let installedHook: InstalledJavaHook;
      let overload: HookedOverload;
      try {
        installedHook = this.prepareHook(hook, target);
        overload = this.hookedOverload(hook.method, `${logTypeName(hook.method.holder.$className)}.${hook.methodName}`);
      } catch (e) {
        this.reportFailure(hook, target, e);
        continue;
      }
      // Until all hooks are installed, as a filter would drop the calls for a hook that it doesn't know.
      this.removeNativeFilter(overload);
      changedOverloads.add(overload);
      // Copy-on-write so an in-flight call finishes with the hooks it started with.
      overload.hooks = [...overload.hooks, installedHook];
      hook.sameHookCalls?.addHook();
      logger.info(`Hooked ${target}(${logTypeNames(hook.method.argumentTypes.map((t) => t.className ?? t.name))})${fromSource(source)}`);
      const { callerFilter } = hook.hookSettings;
      if (callerFilter) {
        logger.debug(`Caller filter on ${target}: records calls by their Java callers: ${JSON.stringify(callerFilter)}`);
      }
      countSuccessfulHooks++;
    }
    for (const overload of changedOverloads) this.updateNativeFilter(overload);
    return countSuccessfulHooks;
  }

  // Lets C code drop the calls that no hook records, if this only depends on the object and the callers.
  private updateNativeFilter(overload: HookedOverload): void {
    this.removeNativeFilter(overload);
    const { hooks, observers, barriers } = overload;
    if (hooks.length === 0 || observers.length > 0 || barriers.length > 0 || overload.resumesCalls) return;
    // It would count the calls that go on with an earlier one.
    if (overload.isSuspendFunction) return;
    try {
      const nativeFilter = JavaNativeFilter.create(
        overload.method,
        hooks.map(({ hook, receiverClasses }) => ({ callerFilter: hook.hookSettings.callerFilter, receiverClasses })),
      );
      if (!nativeFilter) return;
      // Its JNI calls let other threads run JavaScript, and one of them may have changed the hooks and called this too.
      if (overload.hooks !== hooks || overload.observers !== observers || overload.barriers !== barriers || overload.nativeFilter) {
        nativeFilter.release();
        return;
      }
      nativeFilter.attach();
      overload.nativeFilter = nativeFilter;
      overload.nativeFilters.push(nativeFilter);
      for (const { hook } of hooks) {
        // Calls can still be in the code of the earlier one.
        const earlierCalls = hook.nativeFilteredCalls;
        hook.nativeFilteredCalls = () => (earlierCalls?.() ?? 0) + nativeFilter.filteredCalls;
      }
      logger.debug(`Calls of ${overload.target} are filtered in native code`);
    } catch (e) {
      logger.debug(`Calls of ${overload.target} are filtered in JS, as the native filter failed: ${e}`);
    }
  }

  private removeNativeFilter(overload: HookedOverload): void {
    const { nativeFilter } = overload;
    if (!nativeFilter) return;
    nativeFilter.detach();
    overload.nativeFilter = undefined;
    this.retiredReplacements.releaseWhenIdle(nativeFilter, () => nativeFilter.release());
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
    const changedOverloads = new Set<HookedOverload>();
    for (const hook of hooks) {
      this.forgetFailure(hook);
      const key = hook.method.handle.toString();
      const overload = this.hookedOverloads.get(key);
      const installedHook = overload?.hooks.find((installed) => installed.hook === hook);
      if (!overload || !installedHook) continue;

      overload.hooks = overload.hooks.filter((installed) => installed !== installedHook);
      changedOverloads.add(overload);
      installedHook.hook.sameHookCalls?.removeHook();
      toRevert.add(key);
    }
    this.recordSuspendedCallsOf(new Set(hooks));
    if (![...this.hookedOverloads.values()].some((overload) => overload.isSuspendFunction && overload.hooks.length > 0)) {
      for (const [key, overload] of this.hookedOverloads) {
        if (!overload.resumesCalls) continue;
        overload.resumesCalls = false;
        changedOverloads.add(overload);
        toRevert.add(key);
      }
    }
    for (const overload of changedOverloads) this.updateNativeFilter(overload);
    this.revertUnused(toRevert);
  }

  // Revert in LIFO order so methods sharing an ART trampoline unwind cleanly.
  private revertUnused(keys: Set<string>): void {
    for (const key of [...this.hookedOverloads.keys()].reverse()) {
      if (!keys.has(key)) continue;
      const overload = this.hookedOverloads.get(key)!;
      if (overload.hooks.length > 0 || overload.observers.length > 0 || overload.barriers.length > 0 || overload.resumesCalls) continue;
      try {
        this.retiredReplacements.revert(overload.method, allCallsOf(overload));
      } catch (e) {
        logger.warn(`Failed to unhook ${overload.target}: ${e}`);
        continue;
      }
      this.hookedOverloads.delete(key);
    }
  }

  override async prepareDetach(): Promise<void> {
    this.detaching = true;
    // Revert in LIFO order so shared ART trampolines unwind cleanly.
    for (const overload of [...this.hookedOverloads.values()].reverse()) {
      this.removeNativeFilter(overload);
      try {
        this.retiredReplacements.revert(overload.method, allCallsOf(overload));
      } catch (e) {
        logger.warn(`Failed to unhook ${overload.target}: ${e}`);
      }
      for (const { hook } of overload.hooks) hook.sameHookCalls?.removeHook();
    }
    this.hookedOverloads.clear();
    Java.vm.perform(() => this.suspendedCalls.takeAll().forEach(({ calls }) => this.recordWithoutResult(calls)));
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
    hook.inheritedBy?.forEach(resolveClassMembers);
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
      className: hookedClassName(hook),
      namesReceiver: hook.methodType === "instance" && (hook.inheritedBy !== undefined || !isFinalClass(hook.method.holder)),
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
      receiverClasses: hook.inheritedBy?.map(classReferenceOf),
      matchedClasses: new Map(),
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
      const returnValue = overload.callOriginal(instance, args);
      this.runObservers(overload, instance, args, returnValue);
      return returnValue;
    }
    const calls: JavaHookCall[] = [];
    let suspended: SuspendedCall<JavaSuspendedCalls> | undefined;
    let returnValue;
    try {
      try {
        let unsafeContext: UnsafeContext | undefined | null = null;
        const detectUnsafe = () => (unsafeContext === null ? (unsafeContext = detectUnsafeContext()) : unsafeContext);
        if (overload.resumesCalls) this.recordResumedCalls(instance, args, enterTid);
        const continuation = overload.isSuspendFunction ? args[args.length - 1] : undefined;
        const continuationClass = continuation && continuationClassOf(continuation);
        // Its first call has the arguments.
        const goesOn = continuationClass && isResumed(continuation, continuationClass);
        for (const installedHook of goesOn ? [] : overload.hooks) {
          const call = this.enterHook(installedHook, instance, args, detectUnsafe, enterTid);
          if (call) calls.push(call);
        }
        // After the filters, so that a call the hook doesn't record isn't changed either.
        for (const call of calls) this.applyParamSets(call, overload, args);
        // Before the call, as another thread can have the result before it returns.
        if (continuationClass && calls.length > 0) suspended = this.awaitResult(continuation, continuationClass, overload, calls, instance, args);
      } finally {
        leaveHookCode(enterTid);
      }

      try {
        returnValue = overload.callOriginal(instance, args);
      } catch (e) {
        if (suspended) this.suspendedCalls.remove(suspended);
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
      if (overload.isSuspendFunction && calls.length > 0 && isSuspendedMarker(returnValue)) {
        this.keepSuspended(suspended, calls);
        return returnValue;
      }
      if (suspended) this.suspendedCalls.remove(suspended);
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

  // Undefined if frooky can't see the result later.
  private awaitResult(
    continuation: Java.Wrapper,
    { resume }: ContinuationClass,
    overload: HookedOverload,
    calls: JavaHookCall[],
    instance: Java.Wrapper,
    args: any[],
  ): SuspendedCall<JavaSuspendedCalls> | undefined {
    try {
      const resuming = this.hookedOverload(resume, `${logTypeName(resume.holder.$className)}.${resume.methodName}`);
      if (!resuming.resumesCalls) {
        resuming.resumesCalls = true;
        this.updateNativeFilter(resuming);
      }
    } catch (e) {
      if (!this.detaching) logger.warn(`The results of ${overload.target} that come later can't be recorded: ${errorMessage(e)}`);
      return undefined;
    }
    for (const call of calls) call.receiver = this.receiverOf(call.installedHook, instance);
    const readsArgs = calls.some(({ installedHook }) => installedHook.outArgDecoders.length > 0);
    return this.suspendedCalls.add(continuation.$h, { calls, overload, args: readsArgs ? keepArgs(args) : () => [] });
  }

  private keepSuspended(suspended: SuspendedCall<JavaSuspendedCalls> | undefined, calls: JavaHookCall[]): void {
    if (!suspended || this.detaching) {
      if (!suspended || this.suspendedCalls.remove(suspended)) this.recordWithoutResult(calls);
      return;
    }
    suspended.isSuspended = true;
    for (const { calls } of this.suspendedCalls.takeExcess()) this.recordWithoutResult(calls);
  }

  // `args` has the result for the coroutine of `continuation`, which a `set` replaces.
  private recordResumedCalls(continuation: Java.Wrapper, args: any[], tid: number): void {
    for (const { calls, overload, args: callArgs } of this.suspendedCalls.take(continuation.$h)) {
      const grouped = calls.length > 1 && openCallGroup(tid);
      try {
        const failure = failureOf(args[0]);
        let setResult: { value: any } | undefined;
        for (const call of calls) setResult = this.leaveHook(call, undefined, callArgs(), args[0], overload, failure) ?? setResult;
        if (setResult) args[0] = setResult.value;
      } catch (e) {
        logger.error(`Failed to record the result of ${overload.target}: ${e}`);
      } finally {
        if (grouped) closeCallGroup(tid);
      }
    }
  }

  private recordWithoutResult(calls: readonly JavaHookCall[]): void {
    for (const call of calls) {
      const { hook, matchesReturnFilter } = call.installedHook;
      if (matchesReturnFilter) countFilteredCall(hook);
      else this.addEvent(call, undefined, hook.returns && { type: hook.returns.type, value: SUSPENDED_VALUE });
    }
  }

  private recordSuspendedCallsOf(hooks: ReadonlySet<JavaHook>): void {
    for (const suspended of this.suspendedCalls.suspended) {
      const isRemoved = ({ installedHook }: JavaHookCall) => hooks.has(installedHook.hook);
      const removed = suspended.calls.filter(isRemoved);
      if (removed.length === 0) continue;
      suspended.calls = suspended.calls.filter((call) => !isRemoved(call));
      this.recordWithoutResult(removed);
    }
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
    // Before the callerFilter, which reads the whole Java stack.
    if (installedHook.filtersArgs) {
      try {
        filteredArgs = this.decodeFilteredArgs(args, inArgDecoders, logTarget);
      } catch (e) {
        this.reportHookError(hook, e, `Decoder error during 'onEnter' argument decoding of ${target}`);
        return null;
      }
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
    if (inArgDecoders.length > 0) {
      try {
        decodedArgs.in = this.decodeArgs(args, inArgDecoders, logTarget, undefined, filteredArgs);
      } catch (e) {
        this.reportHookError(hook, e, `Decoder error during 'onEnter' argument decoding of ${target}`);
        return null;
      }
    }
    const activeSameHook = sameHookCalls?.enter(enterTid, hook, isInstance ? instance.$h : undefined);
    return { installedHook, logTarget, stackTrace, decodedArgs, activeSameHook };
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

  // Without `instance` if the call has returned earlier.
  private leaveHook(
    call: JavaHookCall,
    instance: Java.Wrapper | undefined,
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
      try {
        decodedArgs.out = this.decodeArgs(args.map(afterCall), outArgDecoders, logTarget);
      } catch (e) {
        this.reportHookError(hook, e, `Decoder error during 'onLeave' argument decoding of ${target}`);
        return undefined;
      }
      this.addEvent(call, instance, undefined, exception);
      return undefined;
    }
    // Before the 'out' parameters, as its filter can drop the call.
    let decodedRetValue: DecodedValue | undefined;
    if (retTypeDecoder) {
      try {
        const isReceiver = returnedReceiver && instance && isSameReference(instance, returnValue) && returnedReceiver.appliesTo(returnValue);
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

    this.addEvent(call, instance, decodedRetValue);
    return setReturnValue;
  }

  private addEvent(call: JavaHookCall, instance: Java.Wrapper | undefined, returnValue?: DecodedValue, exception?: DecodedException): void {
    const { installedHook, decodedArgs, stackTrace } = call;
    const { hook } = installedHook;
    const { objectId, matchedClass, objectClass } = call.receiver ?? this.receiverOf(installedHook, instance!);
    const event = new JavaHookEvent(hook, objectId, decodedArgs, returnValue, stackTrace, exception, matchedClass, objectClass);
    this.frookyAgent.addEventToLog(event, hook);
  }

  private receiverOf(installedHook: InstalledJavaHook, instance: Java.Wrapper): Receiver {
    const { hook, className, namesReceiver } = installedHook;
    const objectId = hook.methodType === "instance" ? javaIdentityHashCode(instance) : undefined;
    const receiverClass = namesReceiver ? classOfReceiver.of(instance.$h) : undefined;
    const matchedClass = receiverClass === undefined ? undefined : matchedClassOf(installedHook, instance, receiverClass);
    return { objectId, matchedClass, objectClass: receiverClass === (matchedClass ?? className) ? undefined : receiverClass };
  }
}
