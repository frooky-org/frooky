import ObjC from "frida-objc-bridge";
import type { AgentContext } from "../../../shared/hook/agentContext";
import { moduleRegistry } from "../../../shared/gum/moduleRegistry";
import type { FunctionHook, NativeFiltering } from "../../../shared/gum/functionListeners";
import { FunctionListeners } from "../../../shared/gum/functionListeners";
import type { HookedCodeRange } from "../../../shared/gum/hookedCodeIndex";
import { HookedCodeIndex, INTERCEPTOR_PATCH_BYTES } from "../../../shared/gum/hookedCodeIndex";
import type { NativeArgSlot } from "../../../shared/gum/nativeFloatArgs";
import { collectArgs, planFloatRetTypeSlot, readFloatArgBits, writeArgSlot, writeFloatRegister } from "../../../shared/gum/nativeFloatArgs";
import { NativeCallerFilter, onlyMatchingCallers } from "../../../shared/gum/nativeCallerFilter";
import { detectUnsafeContext } from "../../../shared/gum/unsafeContext";
import type { ResolvedDecoder } from "../../../shared/decoders/framework/decoderChain";
import type { Decodable, Param } from "../../../shared/decoders/framework/decodable";
import type { DecodedException, DecodedArgs, DecodedValue } from "../../../shared/decoders/framework/decodedValue";
import { VOID_RETURN_VALUE } from "../../../shared/decoders/framework/decodedValue";
import type { ObjcHookTarget } from "../../../shared/output/frookyOutput";
import type { ArgMatcher } from "../../../shared/hook/argFilter";
import { countFilteredCall, countUnrecordedCall } from "../../../shared/hook/hook";
import { guardHookCode } from "../../../shared/hook/hookCodeGuard";
import type { ObjcHookDeclaration } from "../../../shared/hook/hookDeclaration";
import type { ActiveSameHookCall } from "../../../shared/hook/sameHookCalls";
import { SameHookCalls, sameHookCallsOf } from "../../../shared/hook/sameHookCalls";
import type { RunningCall, UnwindHandler } from "../../../shared/hook/unwoundCalls";
import { unwoundCalls } from "../../../shared/hook/unwoundCalls";
import type { LaterHooks, ParamDecoder, Resolution } from "../../../shared/hook/hookManager";
import { HookManager } from "../../../shared/hook/hookManager";
import { parseObjcMethodName } from "../../../shared/input/inputObjcHookCollection";
import { logger } from "../../../shared/logger";
import type { CTypes } from "../../../shared/native/nativeTypes";
import type { HookStackTrace, PlatformStackTrace } from "../../../shared/platformStackTrace";
import { EMPTY_STACK_TRACE, needsStackTrace } from "../../../shared/platformStackTrace";
import { runOnJsThread } from "../../../shared/jsThread";
import { errorMessage, FilterMismatchError, fromSource, plural } from "../../../shared/utils";
import type { NamePattern } from "../../../shared/namePattern";
import { compileNamePattern } from "../../../shared/namePattern";
import { isInApp } from "../../appBundle";
import { unwatchExceptions, watchExceptions } from "../../iosExceptions";
import { infoOfClass, nameOfClass } from "../decoders/helpers/objcClassInfo";
import { loadedClasses } from "../../loadedClasses";
import { lookUpTypes } from "../../typeLookup";
import { ObjcDecoderResolver } from "../decoders/framework/objcDecoderResolver";
import { ObjcUnsupportedValue } from "../decoders/framework/objcUnsupportedValue";
import { objcClassNamesInModules } from "../objcClasses";
import { ownMethodsByImplementation } from "../objcMethodImplementations";
import { isObservedClass, loadedSubclasses, subclassesOverriding } from "../objcSubclasses";
import type { ArgPlace, StructPlace } from "../objcStructs";
import { argCountOf, planArgPlaces, readReturnedStruct, readsRegisters, readStructArg, returnsInMemory } from "../objcStructs";
import type { StructLayout } from "../objcBridgeWorkarounds";
import { loadedObjcClassNames, parseObjcMethodEncoding } from "../objcBridgeWorkarounds";
import { argSlotType, isTypedefOfObject, normalizeObjcType, ObjcTypes } from "../objcTypes";
import type { ObjcHook } from "./objcHook";
import { describeObjcHook, objcMethodName } from "./objcHook";
import { ObjcHookEvent } from "./objcHookEvent";
import type { SwizzledObjcHook } from "./objcSwizzle";
import { ObjcSwizzler, swizzleCallTypes } from "./objcSwizzle";
import { DETACH_RELEASE_TIMEOUT_MS } from "../../../shared/hook/retiredCalls";
import type { ObjcSetValue } from "./objcSetValue";
import { objcSetBits, objcSwizzleValue } from "./objcSetValue";
import type { ObjcChanges } from "./objcValueChanges";
import { planObjcChanges } from "./objcValueChanges";

// `auto` uses Interceptor where patching works and falls back to swizzling; `swizzle` forces swizzling where supported.
export type ObjcHookMechanism = "auto" | "swizzle";

export type ObjcHookOptions = {
  mechanism?: ObjcHookMechanism;
  codeSigningPolicy?: CodeSigningPolicy;
  // Custom attach functions fall back to JS callerFilter checks because NativeFilteredListener attaches directly.
  attach?: (address: NativePointer, callbacks: InvocationListenerCallbacks) => InvocationListener;
};

// `self` and `_cmd` occupy the first two argument registers.
const IMPLICIT_ARG_COUNT = 2;

// Entry range of a swizzle NativeCallback used by the crash reporter to attribute faults after release.
const SWIZZLE_CALLBACK_ENTRY_BYTES = 16;

type InstalledObjcHook = FunctionHook<InvocationArguments, InvocationReturnValue, ObjcHookCall> &
  SwizzledObjcHook<ObjcHookCall> & {
    target: string;
    swizzled: boolean;
    // Includes self, _cmd, and general-purpose register arguments.
    argCount: number;
    readsFpRegisters: boolean;
  };

// What a call of a hook does, worked out once when it's installed.
type ObjcCallPlan = {
  hook: ObjcHook;
  target: string;
  // A swizzle gets each argument from Frida.
  inArgDecoders: ParamDecoder<NativePointer>[];
  outArgDecoders: ParamDecoder<NativePointer>[];
  // The Interceptor has to know the registers, so an argument in unknown ones isn't decoded.
  inRegisterDecoders: ParamDecoder<NativePointer>[];
  outRegisterDecoders: ParamDecoder<NativePointer>[];
  retTypeDecoder?: ResolvedDecoder<NativePointer>;
  matchesReturnFilter?: ArgMatcher;
  filtersArgsOut: boolean;
  argPlaces: ArgPlace[];
  argSlots: NativeArgSlot[];
  structArgs: { place: StructPlace; index: number }[];
  returnLayout?: StructLayout;
  returnedInMemory: boolean;
  floatRetSlot: ReturnType<typeof planFloatRetTypeSlot>;
  changes: ObjcChanges;
  // A swizzle passes each value on with the callback type of its slot, which is not always the register's width.
  swizzleTypes: ReturnType<typeof swizzleCallTypes>;
  needsArgs: boolean;
  recordsStackTrace: boolean;
  unwindHandler: UnwindHandler<ObjcHookCall>;
};

const OBJC_NATIVE_FILTERING: NativeFiltering<InstalledObjcHook> = {
  jsListenerReason: (installedHook) => (installedHook.needsStackTrace ? "a hook records stack traces" : undefined),
  argCount: (installedHook) => installedHook.argCount,
  readsRegisters: (installedHook) => installedHook.readsFpRegisters,
  statsHook: (installedHook) => installedHook.hook,
  describe: (installedHook) => installedHook.target,
};

// `sp` is NULL if a swizzle runs the hook, as it knows this for all hooks of the method.
type ObjcHookCall = RunningCall & {
  logTarget: string;
  self: NativePointer;
  // Saved for `out` params because InvocationArguments is only valid during onEnter.
  args: NativePointer[];
  argsIn: DecodedValue[];
  // Only of a call that an exception can leave.
  argsOut?: DecodedValue[];
  outArgDecoders: ParamDecoder<NativePointer>[];
  // The address at which the caller wants a large struct.
  returnedStruct?: NativePointer;
  // What the method itself returned, which can be the length of an `out` param.
  returned?: NativePointer;
  stackTrace: HookStackTrace;
  decodeMs: number;
  // Only of a hook that sets the return value: what the method returned, and what the caller gets instead.
  result?: { returnValue?: DecodedValue };
  setReturnValue?: ObjcSetValue;
  activeSameHook?: ActiveSameHookCall<ObjcHook, NativePointer>;
};

type UncheckedHook = { hook: ObjcHook; source?: string };

function inFloatRegister(type: string, types?: CTypes): boolean {
  return argSlotType(type, types) !== "void *";
}

// Each objc_copyClassNamesForImage call scans the entire Objective-C class table, so beyond two images a single
// cached objc_getClassList pass is faster.
const MAX_PER_IMAGE_CLASS_LOOKUPS = 2;

export function loadedClassesMatching(
  pattern: NamePattern,
  loadedClassNames?: readonly string[],
  addedModules?: readonly Module[],
): Map<string, ObjC.Object> {
  const classes = new Map<string, ObjC.Object>();
  const names = addedModules
    ? (objcClassNamesInModules(addedModules, MAX_PER_IMAGE_CLASS_LOOKUPS) ?? loadedObjcClassNames())
    : (loadedClassNames ?? loadedObjcClassNames());
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (!pattern.test(name) || isObservedClass(name)) continue;
    const objcClass = ObjC.classes[name];
    if (objcClass) classes.set(name, objcClass);
  }
  return classes;
}

// The class that has the method itself: `objcClass` or a superclass of it, or the metaclass for a class method.
function declaringClassOf(objcClass: ObjC.Object, methodName: string): { handle: NativePointer; isOwn: boolean } | undefined {
  const { class_getInstanceMethod, class_getSuperclass, object_getClass, sel_registerName } = ObjC.api;
  const selector: NativePointer = sel_registerName(Memory.allocUtf8String(methodName.slice(2)));
  const cls: NativePointer = methodName[0] === "+" ? object_getClass(objcClass.handle) : objcClass.handle;
  const method: NativePointer = class_getInstanceMethod(cls, selector);
  if (method.isNull()) return undefined;
  let handle = cls;
  for (;;) {
    const superclass: NativePointer = class_getSuperclass(handle);
    if (superclass.isNull() || !method.equals(class_getInstanceMethod(superclass, selector))) return { handle, isOwn: handle.equals(cls) };
    handle = superclass;
  }
}

// An inherited method also runs for the other subclasses of the class that implements it.
function isReceiverOf(hook: ObjcHook, self: NativePointer): boolean {
  if (hook.declaringClass === undefined) return true;
  const ownClass: NativePointer = hook.methodType === "class" ? self : ObjC.api.object_getClass(self);
  if (infoOfClass(ownClass).ancestors.includes(hook.objcClass)) return true;
  countFilteredCall(hook);
  return false;
}

const UNSWIZZLABLE =
  "takes or returns a union, bit field, vector or C++ class by value, or a small struct on the stack, which a swizzle can't pass on";

export class ObjcHookManager extends HookManager<ObjcHookDeclaration, ObjcHook, NativePointer> {
  private readonly installedHooks = new Map<ObjcHook, InstalledObjcHook>();
  private readonly classes = new WeakMap<ObjcHook, ObjC.Object>();
  // Those that name one class, without a pattern or `includeSubclasses`.
  private readonly hooksOfOneClass = new WeakSet<ObjcHook>();
  private readonly uncheckedHooks: UncheckedHook[] = [];
  private readonly hookIndex = new HookedCodeIndex<ObjcHook>("objc");
  private readonly listeners: FunctionListeners<InvocationArguments, InvocationReturnValue, InstalledObjcHook>;
  private readonly swizzler = new ObjcSwizzler<ObjcHookCall>();
  private readonly mechanism: ObjcHookMechanism;
  private readonly codeSigningPolicy: CodeSigningPolicy;
  // Modules where Interceptor patching failed (e.g. dyld shared cache under Gadget); subsequent methods swizzle directly.
  private readonly unpatchableModules = new Set<string>();
  private readonly sameHookGroups = new WeakMap<ObjcHookDeclaration, Map<string, SameHookCalls<ObjcHook, NativePointer>>>();

  constructor(platformStackTrace: PlatformStackTrace, frookyAgent: AgentContext, options: ObjcHookOptions = {}) {
    super(platformStackTrace, frookyAgent);
    this.mechanism = options.mechanism ?? "auto";
    this.codeSigningPolicy = options.codeSigningPolicy ?? Process.codeSigningPolicy;
    const attach = options.attach ?? ((address, callbacks) => Interceptor.attach(address, callbacks));
    this.listeners = new FunctionListeners((address, callbacks) => attach(address, callbacks), options.attach ? undefined : OBJC_NATIVE_FILTERING);
  }

  protected resolveDecoder(decodable: Decodable): ResolvedDecoder<NativePointer> {
    return new ObjcDecoderResolver(decodable).resolveDecoder();
  }

  async resolveHooks(
    declarations: ObjcHookDeclaration[],
    source?: string,
    laterHooks?: LaterHooks<ObjcHook[]>,
  ): Promise<Resolution<ObjcHook[] | null>[]> {
    logger.info(
      `Resolving ${plural(declarations.length, "Objective-C hook")} in ${plural(new Set(declarations.map((h) => h.objcClass)).size, "class", "classes")}${fromSource(source)}`,
    );

    const indicesByLookup = new Map<string, number[]>();
    declarations.forEach((declaration, i) => {
      const key = `${declaration.objcClass}${declaration.includeSubclasses ? " with subclasses" : ""}`;
      let list = indicesByLookup.get(key);
      if (!list) {
        list = [];
        indicesByLookup.set(key, list);
      }
      list.push(i);
    });

    let loadedClassNames: readonly string[] | undefined;

    const results: Resolution<ObjcHook[] | null>[] = new Array(declarations.length);
    for (const indices of indicesByLookup.values()) {
      const { objcClass: className, includeSubclasses = false } = declarations[indices[0]];
      const pattern = className.includes("*") ? compileNamePattern(className) : undefined;
      const findClasses = (addedModules?: readonly Module[]): Map<string, ObjC.Object> => {
        if (pattern) {
          if (!addedModules) loadedClassNames ??= loadedObjcClassNames();
          return loadedClassesMatching(pattern, loadedClassNames, addedModules);
        }
        const objcClass = ObjC.classes[className];
        return objcClass ? new Map([[className, objcClass]]) : new Map();
      };
      const resolutions = lookUpTypes<ObjC.Object, ObjcHook>({
        indices,
        // Treat includeSubclasses as a pattern so subclasses loaded later are hooked too.
        isPattern: pattern !== undefined || includeSubclasses,
        find: (addedModules) => {
          const classes = findClasses(addedModules);
          if (!includeSubclasses) return classes;
          const withSubclasses = new Map(classes);
          for (const objcClass of classes.values()) {
            for (const [name, subclass] of loadedSubclasses(objcClass)) withSubclasses.set(name, subclass);
          }
          return withSubclasses;
        },
        hooksFor: (index, classes) => {
          const hooks = classes.flatMap((objcClass) => this.resolveMethods(objcClass, declarations[index]));
          if (!pattern && !includeSubclasses) for (const hook of hooks) this.hooksOfOneClass.add(hook);
          return hooks;
        },
        warnNoHooks: (index) => logger.warn(`No class matching '${className}' implements ${declarations[index].method}${fromSource(source)}`),
        install: (hooks) => this.registerHooks(hooks, source),
        laterHooks,
      });
      indices.forEach((index, i) => {
        results[index] = resolutions[i];
      });
    }
    return results;
  }

  // Once the hooks are installed, as the checks only warn and take much longer than installing a hook. Listing the subclasses
  // takes ~100 ms on an iPhone without a jailbreak, where no C code can do it.
  private checkLater(hook: ObjcHook, source?: string): void {
    this.uncheckedHooks.push({ hook, source });
    if (this.uncheckedHooks.length > 1) return;
    const onError = (e: unknown) => logger.debug(`Couldn't check the classes of the hooked methods: ${e}`);
    // Guarded, as a hook file may hook what the checks call.
    runOnJsThread(guardHookCode(() => this.checkClasses(this.uncheckedHooks.splice(0)), onError));
  }

  private checkClasses(unchecked: readonly UncheckedHook[]): void {
    const byClass = new Map<string, UncheckedHook[]>();
    for (const entry of unchecked) {
      if (!this.installedHooks.has(entry.hook)) continue;
      const key = `${this.classes.get(entry.hook)!.handle} ${entry.source}`;
      const hooks = byClass.get(key);
      if (hooks) hooks.push(entry);
      else byClass.set(key, [entry]);
    }
    for (const hooks of byClass.values()) {
      this.warnAboutOverridingSubclasses(hooks.filter(({ hook }) => this.hooksOfOneClass.has(hook)));
      // A swizzle only replaces its own method.
      this.warnAboutSharedImplementations(hooks.filter(({ hook }) => !this.installedHooks.get(hook)!.swizzled));
    }
  }

  private warnAboutOverridingSubclasses(hooks: readonly UncheckedHook[]): void {
    if (hooks.length === 0) return;
    const overridingByHook = subclassesOverriding(
      this.classes.get(hooks[0].hook)!,
      // A swizzled method has another implementation now, which the subclasses inherit.
      hooks.map(({ hook: { methodType, selector, address, methodHandle } }) => ({
        kind: methodType === "class" ? "+" : "-",
        selector,
        implementation: methodHandle ? ObjC.api.method_getImplementation(methodHandle) : address,
      })),
    );
    for (const [i, { hook, source }] of hooks.entries()) {
      const overriding = overridingByHook[i];
      if (overriding.length === 0) continue;
      const examples = overriding.slice(0, 3).join(", ") + (overriding.length > 3 ? ", ..." : "");
      logger.warn(
        `${plural(overriding.length, "loaded subclass", "loaded subclasses")} of ${hook.objcClass} ${overriding.length === 1 ? "implements" : "implement"} ${describeObjcHook(hook)} themselves (${examples}), so their calls aren't recorded: set 'includeSubclasses: true' on the collection to hook them too${fromSource(source)}`,
      );
    }
  }

  private warnAboutSharedImplementations(hooks: readonly UncheckedHook[]): void {
    if (hooks.length === 0) return;
    const { hook: firstHook, source } = hooks[0];
    const hookedByImplementation = new Map<string, Set<string>>();
    for (const { hook } of hooks) {
      const address = hook.address.strip().toString();
      hookedByImplementation.set(address, (hookedByImplementation.get(address) ?? new Set()).add(objcMethodName(hook)));
    }
    const methodsByImplementation = ownMethodsByImplementation(this.classes.get(firstHook)!);
    for (const [address, hooked] of hookedByImplementation) {
      const sharing = methodsByImplementation.get(address) ?? [];
      if (sharing.length < 2) continue;
      const examples = sharing.slice(0, 5).join(", ") + (sharing.length > 5 ? ", ..." : "");
      const recording =
        hooked.size === 1
          ? `the hook of ${[...hooked][0]} records the calls of all of them as its own`
          : `the hooks of ${[...hooked].join(", ")} each record the calls of all of them as their own`;
      logger.warn(
        `${sharing.length} methods of ${firstHook.objcClass} share one implementation (${examples}), as a release build folds methods of the same machine code into one: ${recording}${fromSource(source)}`,
      );
    }
  }

  private resolveMethods(objcClass: ObjC.Object, declaration: ObjcHookDeclaration): ObjcHook[] {
    const { kind, selector } = parseObjcMethodName(declaration.method);
    const pattern = selector.includes("*") ? compileNamePattern(selector) : undefined;
    let methodNames: string[];
    if (pattern) {
      methodNames = objcClass.$ownMethods.filter((name: string) => {
        const ownSelector = name.slice(2);
        return (!kind || name[0] === kind) && pattern.test(ownSelector);
      });
    } else {
      const candidates = [kind ?? ["-", "+"]].flat().map((prefix) => `${prefix} ${selector}`);
      const ownMethods = candidates.filter((name) => declaringClassOf(objcClass, name)?.isOwn);
      // Only of the named class, as the subclasses and the classes that a pattern matches would inherit the same method.
      const inherits = ownMethods.length === 0 && ObjC.classes[declaration.objcClass]?.handle.equals(objcClass.handle);
      methodNames = inherits ? candidates.filter((name) => declaringClassOf(objcClass, name)).slice(0, 1) : ownMethods;
    }

    const hooks: ObjcHook[] = [];
    for (const methodName of methodNames) {
      try {
        const hook = this.resolveMethod(objcClass, methodName, declaration);
        this.classes.set(hook, objcClass);
        hooks.push(hook);
      } catch (e) {
        logger.warn(`Skipping hook for '${methodName}' of class '${objcClass.$className}': ${errorMessage(e)}`);
      }
    }
    return hooks;
  }

  private resolveMethod(objcClass: ObjC.Object, methodName: string, declaration: ObjcHookDeclaration): ObjcHook {
    const method: ObjC.ObjectMethod = objcClass[methodName];
    const signature = parseObjcMethodEncoding(method.types);
    const objcClassName = objcClass.$className;
    const { handle: classHandle, isOwn } = declaringClassOf(objcClass, methodName)!;
    const declaringClass = isOwn ? undefined : nameOfClass(classHandle);
    if (declaringClass) {
      logger.info(
        `'${objcClassName}' inherits '${declaration.method}' from '${declaringClass}'. Only the calls on '${objcClassName}' and its subclasses are recorded.`,
      );
    }
    const { decoderSettings, types } = declaration;
    // The Interceptor path knows Apple's arm64 registers only.
    const structLayouts = Process.arch === "arm64" ? signature.structLayouts : undefined;
    const ofValue = (structLayout: StructLayout | undefined) => ({
      declaringClass: objcClassName,
      ...(types && { types: types.definitions, settingsByType: types.settings }),
      ...(structLayout && { structLayout }),
    });
    const { cTypes } = new ObjcTypes(types?.definitions);
    // A struct by value is read as what it is, also if the hook file declares another type for it.
    const typeOfParam = (declared: string, i: number) =>
      structLayouts?.args[i] && !["struct", "unknown"].includes(cTypes.shapeOf(declared).kind) ? signature.argTypes[i] : declared;

    const undeclared = signature.argTypes.map((type): Param => ({ type, direction: "in", settings: decoderSettings }));
    if (declaration.params) {
      if (declaration.params.length !== signature.argTypes.length) {
        throw new Error(
          `${plural(declaration.params.length, "param")} declared, but the method takes ${signature.argTypes.length} (without self and _cmd)`,
        );
      }
      const kind = methodName[0] === "+" ? "+" : "-";
      declaration.params.forEach((param, i) => {
        const encodedType = signature.argTypes[i];
        if (inFloatRegister(param.type, cTypes) === inFloatRegister(encodedType)) return;
        const register = inFloatRegister(encodedType) ? "a floating-point" : "a general-purpose";
        logger.warn(
          `Param ${i + 1}${param.name ? ` '${param.name}'` : ""} of ${kind}[${objcClassName} ${methodName.slice(2)}] is declared as '${param.type}', but the method takes '${encodedType}', which is passed in ${register} register: frooky reads it from there and decodes it as '${param.type}'`,
        );
      });
    }

    const methodType = methodName[0] === "+" ? "class" : "instance";
    const selector = methodName.slice(2);
    const sameHookCalls = sameHookCallsOf(this.sameHookGroups, declaration, `${methodType}:${selector}`, () =>
      methodType === "instance" ? new SameHookCalls((a, b) => a.equals(b)) : new SameHookCalls(),
    );

    return {
      objcClass: objcClassName,
      ...(declaringClass && { declaringClass }),
      selector,
      methodType,
      sameHookCalls,
      address: method.implementation,
      methodHandle: method.handle,
      classHandle,
      params: (declaration.params ?? undeclared).map((param, i) => ({
        ...param,
        type: typeOfParam(param.type, i),
        ...ofValue(structLayouts?.args[i]),
        ...(isTypedefOfObject(param.type, signature.argTypes[i], cTypes) && {
          types: { ...types?.definitions, [normalizeObjcType(param.type)]: "id" },
        }),
      })),
      encodedArgTypes: signature.argTypes,
      encodedReturnType: signature.returnType,
      structCallTypes: signature.structCallTypes,
      structLayouts,
      // A method without a return value keeps its `returnFilter`, so that installing the hook fails with the reason.
      ...((signature.returnType !== "void" || declaration.returns?.returnFilter) && {
        returns: { type: signature.returnType, ...ofValue(structLayouts?.returns), settings: declaration.returns ?? decoderSettings },
      }),
      hookSettings: declaration.hookSettings,
      decoderSettings,
    };
  }

  protected installHooks(hooks: ObjcHook[], source?: string): number {
    let countSuccessfulHooks = 0;
    for (const hook of hooks) {
      if (this.installedHooks.has(hook)) {
        countSuccessfulHooks++;
        continue;
      }
      if (this.hasFailed(hook)) continue;
      const target = describeObjcHook(hook);
      try {
        this.install(hook, target);
      } catch (e) {
        this.reportFailure(hook, target, e);
        continue;
      }
      logger.info(`Hooked ${target}${fromSource(source)}`);
      this.checkLater(hook, source);
      countSuccessfulHooks++;
    }
    return countSuccessfulHooks;
  }

  unregisterHooks(hooks: ObjcHook[]): void {
    for (const hook of hooks) {
      this.forgetFailure(hook);
      const installedHook = this.installedHooks.get(hook);
      if (!installedHook) continue;
      if (installedHook.swizzled && hook.methodHandle) {
        this.swizzler.remove(hook.methodHandle, installedHook);
      } else {
        this.listeners.remove(hook.address, installedHook);
      }
      installedHook.callerFilter?.dispose();
      hook.sameHookCalls?.removeHook();
      this.installedHooks.delete(hook);
      this.hookIndex.delete(hook);
    }
  }

  override crashHookLookup(): HookedCodeIndex<ObjcHook> {
    return this.hookIndex;
  }

  // Restores swizzled methods and waits for callbacks to drain before the agent unloads and frees them.
  override async prepareDetach(): Promise<void> {
    this.uncheckedHooks.length = 0;
    unwatchExceptions();
    loadedClasses.stop();
    if (!(await this.swizzler.restoreAll(DETACH_RELEASE_TIMEOUT_MS))) {
      logger.warn(
        `${plural(this.swizzler.retiredCount, "restored Objective-C method")} still in use after ${DETACH_RELEASE_TIMEOUT_MS} ms, the app may crash when frooky detaches`,
      );
    }
  }

  protected override targetOf(hook: ObjcHook): ObjcHookTarget {
    return ObjcHookEvent.targetOf(hook);
  }

  describeInstalledHook(hook: ObjcHook): string | undefined {
    return this.installedHooks.get(hook)?.target;
  }

  otherHooksOnSameFunction(hook: ObjcHook): ObjcHook[] {
    const installedHook = this.installedHooks.get(hook);
    const same = installedHook?.swizzled && hook.methodHandle ? this.swizzler.hooksAt(hook.methodHandle) : this.listeners.hooksAt(hook.address);
    return same.map((other) => other.hook).filter((other) => other !== hook);
  }

  private install(hook: ObjcHook, target: string): void {
    const installedHook = this.createCallbacks(hook, target);
    try {
      installedHook.swizzled = this.addHook(installedHook, target);
    } catch (e) {
      installedHook.callerFilter?.dispose();
      throw e;
    }
    this.installedHooks.set(hook, installedHook);
    hook.sameHookCalls?.addHook();
    watchExceptions();
    const callback = installedHook.swizzled && hook.methodHandle ? this.swizzler.callbackAt(hook.methodHandle) : undefined;
    const range: HookedCodeRange = callback
      ? { start: callback, size: SWIZZLE_CALLBACK_ENTRY_BYTES }
      : { start: hook.address, size: INTERCEPTOR_PATCH_BYTES };
    this.hookIndex.add(hook, { description: target, address: hook.address, ranges: [range] });
    installedHook.callerFilter?.report();
  }

  private addHook(installedHook: InstalledObjcHook, target: string): boolean {
    const { hook } = installedHook;
    const { methodHandle, address } = hook;
    const callTypes = swizzleCallTypes(hook);
    if (methodHandle !== undefined && callTypes && this.swizzler.hooksAt(methodHandle).length > 0) {
      this.swizzler.add(methodHandle, address, callTypes, installedHook);
      return true;
    }
    const first = this.listeners.hooksAt(address).length === 0;
    const swizzle = (reason: string): true => {
      this.swizzler.add(methodHandle!, address, callTypes!, installedHook);
      logger.debug(`${target}: swizzled, as ${reason}`);
      return true;
    };
    const swizzlable = first && methodHandle !== undefined && callTypes !== undefined;
    if (swizzlable) {
      const reason = this.swizzleReason(address);
      if (reason !== undefined) return swizzle(reason);
    } else if (first && this.codeSigningPolicy === "required" && !isInApp(address)) {
      // Interceptor.attach() wouldn't throw, but never see a call.
      throw new Error(`without a jailbreak, frooky can't hook a method of iOS that ${UNSWIZZLABLE}`);
    }
    try {
      this.listeners.add(address, installedHook);
    } catch (e) {
      if (!swizzlable) throw e;
      const module = moduleRegistry.findByAddress(address.strip());
      if (module) this.unpatchableModules.add(module.path);
      return swizzle(`the Interceptor can't patch its implementation: ${errorMessage(e)}`);
    }
    if (first) {
      const why = methodHandle === undefined || swizzlable ? "" : `, as it ${UNSWIZZLABLE}`;
      logger.debug(`${target}: hooked with the Interceptor${why}`);
    }
    return false;
  }

  private swizzleReason(implementation: NativePointer): string | undefined {
    if (this.mechanism === "swizzle") return "swizzling is forced";
    if (this.codeSigningPolicy === "required") return "code signing is required, where the Interceptor is unavailable";
    const module = moduleRegistry.findByAddress(implementation.strip());
    if (module && this.unpatchableModules.has(module.path)) return `the Interceptor failed to patch an implementation in ${module.name}`;
    return undefined;
  }

  private planCalls(hook: ObjcHook, target: string): ObjcCallPlan {
    const returnLayout = hook.structLayouts?.returns;
    const { in: inArgDecoders, out: outArgDecoders } = this.resolveArgDecoders(hook.params, hook.returns);
    const retTypeDecoder = hook.returns && this.resolveRetTypeDecoder(hook.returns);
    const matchesReturnFilter = this.compileReturnFilter(hook.returns?.settings, retTypeDecoder, hook.encodedReturnType === "void");
    // Registers follow the type encoding. Those of the arguments after a value of unknown layout, e.g. a union, aren't known.
    const argPlaces = planArgPlaces(hook.encodedArgTypes, hook.structLayouts?.args);
    const inKnownRegisters = (argDecoder: ParamDecoder<NativePointer>) =>
      argDecoder.argIndex < argPlaces.length ? argDecoder : { ...argDecoder, decoder: new ObjcUnsupportedValue(hook.params[argDecoder.argIndex]) };
    const changes = planObjcChanges(hook, argPlaces);
    const setsArgs = changes.sets.length > 0;
    const plan: ObjcCallPlan = {
      hook,
      target,
      inArgDecoders,
      outArgDecoders,
      inRegisterDecoders: inArgDecoders.map(inKnownRegisters),
      outRegisterDecoders: outArgDecoders.map(inKnownRegisters),
      retTypeDecoder,
      matchesReturnFilter,
      filtersArgsOut: outArgDecoders.some(({ matchesArgFilter }) => matchesArgFilter !== undefined),
      argPlaces,
      // A struct's slot is only a placeholder: readStructArg() replaces its value.
      argSlots: argPlaces.map((place): NativeArgSlot => (place.kind === "struct" ? { kind: "int", argIndex: 0 } : place)),
      structArgs: argPlaces.flatMap((place, index) => (place.kind === "struct" ? [{ place, index }] : [])),
      returnLayout,
      returnedInMemory: returnLayout !== undefined && returnsInMemory(returnLayout),
      floatRetSlot: planFloatRetTypeSlot({ type: argSlotType(hook.encodedReturnType) }),
      changes,
      swizzleTypes: setsArgs || changes.returnSet ? swizzleCallTypes(hook) : undefined,
      needsArgs: inArgDecoders.length > 0 || outArgDecoders.length > 0,
      recordsStackTrace: needsStackTrace(hook.hookSettings),
      unwindHandler: {
        thrown: (call) => this.decodeThrown(plan, call),
        ended: (call, exception) => this.recordEnded(plan, call, exception),
      },
    };
    return plan;
  }

  private createCallbacks(hook: ObjcHook, target: string): InstalledObjcHook {
    const plan = this.planCalls(hook, target);
    const { argPlaces, changes, needsArgs, recordsStackTrace, floatRetSlot, returnLayout } = plan;
    const callerFilter = hook.hookSettings.callerFilter ? new NativeCallerFilter(hook.hookSettings.callerFilter, target) : undefined;
    const reportError = (what: string) => (e: unknown) => this.reportHookError(hook, e, `${what} of ${target}`);
    const enterError = reportError("Decoder error during 'onEnter' argument decoding");
    const skip = (self: NativePointer) => {
      if (isReceiverOf(hook, self)) countUnrecordedCall(hook);
    };
    const enter = guardHookCode(this.enter.bind(this, plan), enterError, (_context, args) => skip(args[0]));
    return {
      hook,
      target,
      callerFilter,
      swizzled: false,
      needsStackTrace: recordsStackTrace,
      maxStackFrames: hook.hookSettings.maxStackFrames,
      argCount: needsArgs ? Math.max(IMPLICIT_ARG_COUNT, argCountOf(argPlaces)) : 1,
      readsFpRegisters: (needsArgs && readsRegisters(argPlaces)) || floatRetSlot !== undefined || returnLayout !== undefined,
      enter: callerFilter ? onlyMatchingCallers(hook, callerFilter, enter) : enter,
      leave: guardHookCode(this.leave.bind(this, plan), reportError("Error during 'onLeave'")),
      ...(changes.sets.length > 0 && {
        changeArgs: guardHookCode(this.changeArgs.bind(this, plan), reportError("Error during 'set' of the arguments")),
        changeSwizzledArgs: this.changeSwizzledArgs.bind(this, plan),
      }),
      ...(changes.returnSet && {
        changeResult: guardHookCode(this.changeResult.bind(this, plan), reportError("Error during 'set' of the return value")),
        changeSwizzledReturn: (_returnValue, call) => this.swizzledReturnOf(plan, call),
      }),
      // The swizzler is in hook code already when it calls these.
      enterSwizzled: (self, args, buildStackTrace, tid, sp) => {
        try {
          return this.enterSwizzled(plan, self, args, buildStackTrace, tid, sp);
        } catch (e) {
          enterError(e);
          return undefined;
        }
      },
      leaveSwizzled: this.leaveSwizzled.bind(this, plan),
      skipSwizzled: skip,
      releaseSwizzled: (call) => {
        if (call.activeSameHook) plan.hook.sameHookCalls?.leave(call.activeSameHook);
      },
      unwindHandler: plan.unwindHandler,
    };
  }

  private enter(plan: ObjcCallPlan, context: InvocationContext, args: InvocationArguments): ObjcHookCall | undefined {
    const { hook, argSlots, inRegisterDecoders } = plan;
    const self = args[0];
    if (!isReceiverOf(hook, self)) return undefined;
    const { sp } = context.context;
    // Most hooks have one method, and reading the thread takes longer than this check.
    const sameHookCalls = hook.sameHookCalls?.canDelegate ? hook.sameHookCalls : undefined;
    const receiver = hook.methodType === "instance" ? self : undefined;
    if (sameHookCalls?.isSuppressed(context.threadId, hook, receiver, sp)) {
      countFilteredCall(hook);
      return undefined;
    }
    let methodArgs: NativePointer[] = [];
    if (plan.needsArgs) {
      methodArgs = collectArgs(args, context.context, argSlots);
      for (const { place, index } of plan.structArgs) methodArgs[index] = readStructArg(place, args, context.context);
      // Pad undecoded arguments after a by-value struct so their decoders still receive a slot.
      for (let i = argSlots.length; i < hook.params.length; i++) methodArgs.push(ptr(0));
    }

    const logTarget = this.callLogTarget(plan.target);
    const decodeStart = Date.now();
    const argsIn = inRegisterDecoders.length > 0 ? this.decodeArgs(methodArgs, inRegisterDecoders, logTarget) : [];
    const decodeMs = Date.now() - decodeStart;
    const stackTrace = plan.recordsStackTrace
      ? this.stackTrace.build(hook.hookSettings, {
          ctx: context.context,
          unsafeContext: detectUnsafeContext(context.context),
          isJavaHook: false,
        })
      : EMPTY_STACK_TRACE;
    const activeSameHook = sameHookCalls?.enter(context.threadId, hook, receiver, sp);
    const call: ObjcHookCall = {
      sp,
      logTarget,
      self,
      args: methodArgs,
      argsIn,
      outArgDecoders: plan.outRegisterDecoders,
      returnedStruct: plan.returnedInMemory ? (context.context as Arm64CpuContext).x8 : undefined,
      stackTrace,
      decodeMs,
      activeSameHook,
    };
    unwoundCalls.enter(call, plan.unwindHandler);
    return call;
  }

  private changeArgs(plan: ObjcCallPlan, context: InvocationContext, args: InvocationArguments, call: ObjcHookCall): void {
    const { changes, inRegisterDecoders } = plan;
    for (const { paramIndex, place, source } of changes.sets) {
      const bits = objcSetBits(source(), place.kind === "float" ? place.byteLength : 8);
      writeArgSlot(args, context.context, place, bits);
      call.args[paramIndex] = bits;
    }
    call.argsIn = this.withChangedArgs(call.argsIn, inRegisterDecoders, call.args, call.logTarget, changes.changedParams);
  }

  private leave(plan: ObjcCallPlan, context: InvocationContext, returnValue: InvocationReturnValue, call: ObjcHookCall): void {
    if (call.activeSameHook) plan.hook.sameHookCalls?.leave(call.activeSameHook);
    if (!unwoundCalls.leave(call)) return;
    const { floatRetSlot, returnLayout } = plan;
    let value: NativePointer = floatRetSlot ? (readFloatArgBits(context.context, floatRetSlot) ?? ptr(0)) : returnValue;
    if (returnLayout) value = call.returnedStruct ?? readReturnedStruct(returnLayout, context.context, returnValue);
    const decodedRetValue = this.decodeReturnOf(plan, call, value);
    if (!this.decodeArgsOut(plan, call)) return;
    if (plan.changes.returnSet) call.result = { returnValue: decodedRetValue };
    else this.record(plan, call, decodedRetValue);
  }

  private changeResult(plan: ObjcCallPlan, context: InvocationContext, returnValue: InvocationReturnValue, call: ObjcHookCall): void {
    if (!call.result) return;
    const { floatRetSlot } = plan;
    const bits = objcSetBits(plan.changes.returnSet!(), floatRetSlot?.byteLength ?? 8);
    if (floatRetSlot) writeFloatRegister(context.context, 0, floatRetSlot.byteLength, bits);
    else returnValue.replace(bits);
    this.record(plan, call, call.result.returnValue, bits);
  }

  private enterSwizzled(
    plan: ObjcCallPlan,
    self: NativePointer,
    args: NativePointer[],
    buildStackTrace: () => HookStackTrace,
    tid: number,
    sp: NativePointer,
  ): ObjcHookCall | undefined {
    const { hook, inArgDecoders, outArgDecoders } = plan;
    if (!isReceiverOf(hook, self)) return undefined;
    const isInstance = hook.methodType === "instance";
    if (hook.sameHookCalls?.isSuppressed(tid, hook, isInstance ? self : undefined, sp)) {
      countFilteredCall(hook);
      return undefined;
    }
    const logTarget = this.callLogTarget(plan.target);
    const decodeStart = Date.now();
    const argsIn = inArgDecoders.length > 0 ? this.decodeArgs(args, inArgDecoders, logTarget) : [];
    const decodeMs = Date.now() - decodeStart;
    const activeSameHook = hook.sameHookCalls?.enter(tid, hook, isInstance ? self : undefined, sp);
    return { sp: NULL, logTarget, self, args, argsIn, outArgDecoders, stackTrace: buildStackTrace(), decodeMs, activeSameHook };
  }

  private changeSwizzledArgs({ inArgDecoders, changes, swizzleTypes }: ObjcCallPlan, rawArgs: (NativePointer | number)[], call: ObjcHookCall): void {
    // The hooks of a call share the array.
    call.args = [...call.args];
    for (const { paramIndex, source } of changes.sets) {
      const slotType = swizzleTypes?.argTypes[paramIndex];
      if (paramIndex >= rawArgs.length || typeof slotType !== "string" || slotType === "...") continue;
      const value = source();
      rawArgs[paramIndex] = objcSwizzleValue(value, slotType);
      call.args[paramIndex] = objcSetBits(value, slotType === "float" ? 4 : 8);
    }
    call.argsIn = this.withChangedArgs(call.argsIn, inArgDecoders, call.args, call.logTarget, changes.changedParams);
  }

  private leaveSwizzled(plan: ObjcCallPlan, returnValue: NativePointer, call: ObjcHookCall): void {
    let decodedRetValue: DecodedValue | undefined;
    try {
      decodedRetValue = this.decodeReturnOf(plan, call, returnValue);
    } catch (e) {
      this.reportHookError(plan.hook, e, `Error during 'onLeave' of ${plan.target}`);
      return;
    }
    if (!this.decodeArgsOut(plan, call)) return;
    call.setReturnValue = plan.changes.returnSet?.();
    const setReturnBits = call.setReturnValue ? objcSetBits(call.setReturnValue, plan.floatRetSlot?.byteLength ?? 8) : undefined;
    this.record(plan, call, decodedRetValue, setReturnBits);
  }

  private swizzledReturnOf({ swizzleTypes }: ObjcCallPlan, call: ObjcHookCall): NativePointer | number | undefined {
    const returnType = swizzleTypes?.returnType;
    if (!call.setReturnValue || typeof returnType !== "string" || returnType === "void") return undefined;
    return objcSwizzleValue(call.setReturnValue, returnType);
  }

  private decodeReturnOf(
    { retTypeDecoder, matchesReturnFilter }: ObjcCallPlan,
    call: ObjcHookCall,
    returnValue: NativePointer,
  ): DecodedValue | undefined {
    if (!retTypeDecoder) return undefined;
    const decodeStart = Date.now();
    const decodedRetValue = this.decodeReturnValue(retTypeDecoder, returnValue, call.logTarget, matchesReturnFilter);
    // Copied, as replace() changes the object that Frida passes.
    if (call.outArgDecoders.length > 0) call.returned = new NativePointer(returnValue);
    call.decodeMs += Date.now() - decodeStart;
    return decodedRetValue;
  }

  // Before `set` changes the return value, as the filter of an `out` parameter can still drop the call.
  private decodeArgsOut({ hook, target }: ObjcCallPlan, call: ObjcHookCall): boolean {
    if (call.outArgDecoders.length === 0) return true;
    const decodeStart = Date.now();
    try {
      call.argsOut = this.decodeArgs(call.args, call.outArgDecoders, call.logTarget, call.returned);
    } catch (e) {
      this.reportHookError(hook, e, `Decoder error during 'onLeave' argument decoding of ${target}`);
      return false;
    }
    call.decodeMs += Date.now() - decodeStart;
    return true;
  }

  private decodeThrown({ target }: ObjcCallPlan, call: ObjcHookCall): void {
    if (call.outArgDecoders.length === 0) return;
    call.argsOut = undefined;
    try {
      call.argsOut = this.decodeArgs(call.args, call.outArgDecoders, call.logTarget);
    } catch (e) {
      if (e instanceof FilterMismatchError) return;
      logger.debug(`Failed to decode the 'out' parameters of ${target}, which threw: ${errorMessage(e)}`);
    }
  }

  // Without the return value, which frooky didn't see. The `out` arguments are those when the exception was thrown, so a method
  // that caught it has none, and doesn't match a filter for them.
  private recordEnded(plan: ObjcCallPlan, call: ObjcHookCall, exception?: DecodedException): void {
    if (call.activeSameHook) plan.hook.sameHookCalls?.leave(call.activeSameHook);
    const { hook } = plan;
    if (!this.installedHooks.has(hook)) return;
    const lacksFilteredArgs = plan.filtersArgsOut && (exception === undefined || !call.argsOut);
    if (plan.matchesReturnFilter || lacksFilteredArgs) countFilteredCall(hook);
    else this.addEvent(hook, call, { in: call.argsIn, out: (exception !== undefined && call.argsOut) || [] }, undefined, call.decodeMs, exception);
  }

  private record(
    { hook, retTypeDecoder }: ObjcCallPlan,
    call: ObjcHookCall,
    returnValue: DecodedValue | undefined,
    setReturnBits?: NativePointer,
  ): void {
    const decodeStart = Date.now();
    let decodedRetValue = returnValue;
    if (retTypeDecoder && decodedRetValue && setReturnBits !== undefined) {
      const what = this.returnValueTarget(call.logTarget);
      decodedRetValue = this.withDecodedSetValue(decodedRetValue, () => this.decodeValue(retTypeDecoder, setReturnBits, what), what);
    }
    const decodedArgs: DecodedArgs = { in: call.argsIn, out: call.argsOut ?? [] };
    this.addEvent(hook, call, decodedArgs, decodedRetValue, call.decodeMs + Date.now() - decodeStart);
  }

  private addEvent(
    hook: ObjcHook,
    { self, stackTrace }: ObjcHookCall,
    decodedArgs: DecodedArgs,
    returnValue: DecodedValue | undefined,
    decodeMs: number,
    exception?: DecodedException,
  ): void {
    const objectId = hook.methodType === "instance" ? String(self) : undefined;
    const returned = hook.encodedReturnType === "void" && exception === undefined ? VOID_RETURN_VALUE : returnValue;
    this.frookyAgent.addEventToLog(new ObjcHookEvent(hook, objectId, decodedArgs, returned, stackTrace, exception), hook, decodeMs);
  }
}
