import type { Metadata } from "frida-swift-bridge/abi";
import type { FunctionHook } from "../../../shared/gum/functionListeners";
import { FunctionListeners } from "../../../shared/gum/functionListeners";
import { HookedCodeIndex, INTERCEPTOR_PATCH_BYTES } from "../../../shared/gum/hookedCodeIndex";
import { NativeCallerFilter } from "../../../shared/gum/nativeCallerFilter";
import { detectUnsafeContext } from "../../../shared/gum/unsafeContext";
import type { ResolvedDecoder } from "../../../shared/decoders/framework/decoderChain";
import type { Decodable, Param } from "../../../shared/decoders/framework/decodable";
import type { DecodedException, DecodedArgs, DecodedValue } from "../../../shared/decoders/framework/decodedValue";
import { VOID_RETURN_VALUE } from "../../../shared/decoders/framework/decodedValue";
import type { SwiftHookTarget } from "../../../shared/output/frookyOutput";
import type { ArgMatcher } from "../../../shared/hook/argFilter";
import { countFilteredCall, countUnrecordedCall } from "../../../shared/hook/hook";
import { enterHookCode, guardHookCode, leaveHookCode } from "../../../shared/hook/hookCodeGuard";
import type { SwiftHookDeclaration } from "../../../shared/hook/hookDeclaration";
import { warnAboutManyHooks } from "../../../shared/hook/manyHooks";
import { sameHookCallsOf } from "../../../shared/hook/sameHookCalls";
import type { LaterHooks, ParamDecoder, Resolution } from "../../../shared/hook/hookManager";
import { HookManager } from "../../../shared/hook/hookManager";
import { setTimeoutOnJsThread } from "../../../shared/jsThread";
import { logger } from "../../../shared/logger";
import type { HookStackTrace } from "../../../shared/platformStackTrace";
import { EMPTY_STACK_TRACE, needsStackTrace } from "../../../shared/platformStackTrace";
import { describeSwiftTarget } from "../../../shared/input/inputSwiftHookCollection";
import { errorMessage, fromSource, plural } from "../../../shared/utils";
import { isInApp } from "../../appBundle";
import { classNamed } from "../../objc/objcClasses";
import { protocolNamed } from "../../objc/objcProtocols";
import { lookUpTypes } from "../../typeLookup";
import { SwiftDecoderResolver } from "../decoders/framework/swiftDecoderResolver";
import type { SwiftHookValue } from "../decoders/helpers/swiftValues";
import { nameOfType } from "../decoders/helpers/swiftMetadata";
import { forgetMissingTypes } from "../decoders/helpers/swiftValueTypes";
import { associatedTypeOf, isSwiftBridgeObject, protocolCodeOf, UNOBSERVABLE_RESULT, unwrapInterceptorValue } from "../swiftBridgeWorkarounds";
import type { SwiftGenericShape } from "../swiftGenerics";
import {
  associatedTypesIn,
  buildGenericSpecialization,
  genericParamName,
  mentionsGenericSwiftParam,
  readRuntimeTypeArguments,
  resolveSwiftGenericShape,
  substituteGenericSwiftParams,
} from "../swiftGenerics";
import { isInout, isMangledSwiftSymbol, returnsVoid, takesSameValues, withoutInout } from "../swiftMethodDeclaration";
import { clearSymbolCaches, hasSwiftSymbols, releaseSymbolCaches, retainSymbolCaches } from "../swiftMethodSymbols";
import type { TypeEntry } from "../swiftRuntimeTypes";
import type { FoundType } from "../swiftTypeLookup";
import { SwiftTypeLookup } from "../swiftTypeLookup";
import type { SwiftHook } from "./swiftHook";
import { attachSwiftHook, describeSwiftHook, isSameSwiftType } from "./swiftHook";
import { SwiftHookEvent } from "./swiftHookEvent";
import type { ResolvedSwiftMethod } from "./swiftMethodResolver";
import { resolveSwiftMethods } from "./swiftMethodResolver";
import { classOf, isClass, nameOfReceiver, SwiftReceivers, SwiftTypeReceiver } from "./swiftReceivers";
import { callerKeyOf, callKeyOf, SwiftSameHookCalls } from "./swiftSameHookCalls";
import type { SwiftValueChanges } from "./swiftSetValue";
import { addressesOf, planSwiftValueChanges, writeMemory, writeRegisters, writeResult } from "./swiftSetValue";

// The type that a method is called on, and the object if it is one.
type Receiver = { type: NativePointer; object?: NativePointer };

// Undefined if the call doesn't say it, e.g. for a struct.
function receiverOf({ protocolCode, hasObject, methodType, classReceiver }: SwiftHook, context: CpuContext): Receiver | undefined {
  const registers = context as unknown as Record<string, NativePointer>;
  const self = registers.x20;
  // Only the code of a protocol gets the type too, as it can run for a struct or an enum.
  if (protocolCode) {
    const type = registers[protocolCode.typeRegister];
    if (methodType === "static" || !isClass(type)) return { type };
    const object = protocolCode.isClassOnly ? self : self.readPointer();
    return { type: classOf(object), object };
  }
  if (classReceiver) return classReceiver.isTypeOf(self) ? { type: self } : undefined;
  return hasObject && !self.isNull() ? { type: classOf(self), object: self } : undefined;
}

const typeRegisterOf = ({ protocolCode }: SwiftHook, context: CpuContext): NativePointer =>
  (context as unknown as Record<string, NativePointer>)[protocolCode!.typeRegister];

// The type that a method is called on, if an event names another one.
const otherType = (type: string, swiftType: string): string | undefined => (isSameSwiftType(type, swiftType) ? undefined : type);

const YIELD_AFTER_MS = 15;
// From which the search takes seconds, in which the app waits.
const MANY_TYPES = 1000;

function groupPriority(declarations: SwiftHookDeclaration[], indices: number[]): number {
  const { swiftType } = declarations[indices[0]];
  if (swiftType.includes("*")) return 2;
  if (indices.every((i) => isMangledSwiftSymbol(declarations[i].method))) return 0;
  return 1;
}

function strippedReason(entries: readonly TypeEntry[]): string {
  const modules = new Map(entries.map(({ module }) => [module.path, module]));
  const stripped = [...modules.values()].filter((module) => !hasSwiftSymbols(module)).map(({ name }) => name);
  if (stripped.length === 0) return "";
  return `: ${stripped.join(", ")} has no Swift symbols, as a build for release strips them, so frooky finds no methods of its structs, enums and classes that no protocol of a library declares`;
}

// Apple's documentation of Swift names a class or a protocol of Objective-C like one of Swift, e.g. `URLSessionDelegate`.
function objcHint(swiftType: string): string {
  const name = swiftType.split(".").at(-1)!;
  for (const objcName of [name, `NS${name}`]) {
    const kind = protocolNamed(objcName) ? "protocol" : classNamed(objcName) ? "class" : undefined;
    if (kind) return ` '${objcName}' is a ${kind} of Objective-C: hook it with 'objcClass: ${objcName}'.`;
  }
  return "";
}

// An app without Swift code can load a library that has some.
async function isSwiftAvailable(): Promise<boolean> {
  const { default: Swift } = await import("frida-swift-bridge");
  return Swift.available;
}

type SwiftLeaveResult = { retval: unknown; thrown?: DecodedException };

type SpecializedSwiftCall = {
  // The one with the code, with its type arguments.
  codeType?: string;
  thrownTypeName?: string;
  inArgDecoders: ParamDecoder<SwiftHookValue>[];
  outArgDecoders: ParamDecoder<SwiftHookValue>[];
  retTypeDecoder?: ResolvedDecoder<SwiftHookValue>;
};

type InstalledSwiftHook = FunctionHook<unknown[], SwiftLeaveResult, SwiftHookCall> & {
  // Whether `enter` would drop the call because of its caller, without side effects.
  dropsCall(context: InvocationContext): boolean;
  hook: SwiftHook;
  target: string;
  inArgDecoders: ParamDecoder<SwiftHookValue>[];
  outArgDecoders: ParamDecoder<SwiftHookValue>[];
  retTypeDecoder?: ResolvedDecoder<SwiftHookValue>;
  matchesReturnFilter?: ArgMatcher;
  changes: SwiftValueChanges;
  callerFilter?: NativeCallerFilter;
  specialize?: (context: InvocationContext) => SpecializedSwiftCall | undefined;
  allocatingHook?: InstalledSwiftHook;
  attachedPrimary?: boolean;
  attachedAllocating?: boolean;
};

function dropsCallForAll(hooks: readonly InstalledSwiftHook[], context: InvocationContext): boolean {
  for (let i = 0; i < hooks.length; i++) if (!hooks[i].dropsCall(context)) return false;
  for (let i = 0; i < hooks.length; i++) countFilteredCall(hooks[i].hook);
  return true;
}

function hookAddresses(hook: SwiftHook): NativePointer[] {
  return hook.allocatingAddress ? [hook.address, hook.allocatingAddress] : [hook.address];
}

// The symbols of `init` and `__allocating_init` are `...fc` and `...fC`.
function mangledSymbolAt(address: NativePointer, { allocatingAddress, mangledSymbol }: SwiftHook): string {
  return allocatingAddress?.equals(address) ? mangledSymbol.replace(/c$/, "C") : mangledSymbol;
}

function isClassInit(hook: SwiftHook): boolean {
  return hook.implementingKind === "class" && (hook.methodName === "init" || hook.methodName === "__allocating_init");
}

function returnedObjectId(raw: unknown, declaredType?: string): string | undefined {
  const unwrapped = declaredType ? unwrapInterceptorValue(raw, declaredType) : raw;
  if (isSwiftBridgeObject(unwrapped) && unwrapped.$kind === "object" && !unwrapped.$handle.isNull()) {
    return String(unwrapped.$handle);
  }
  if (unwrapped instanceof NativePointer && !unwrapped.isNull()) {
    return String(unwrapped);
  }
  return undefined;
}

type SwiftHookResult = { objectId?: string; args: DecodedArgs; returned?: DecodedValue; returnValue?: SwiftHookValue };

type SwiftHookCall = {
  logTarget: string;
  swiftType: string;
  // Of `throws(E)`, if `E` is a type parameter.
  thrownTypeName?: string;
  objectId?: string;
  args: unknown[];
  argsIn: DecodedValue[];
  inArgDecoders: ParamDecoder<SwiftHookValue>[];
  objectClass?: string;
  // Of the parameters that `set` changes after the call.
  outAddresses: NativePointer[];
  // What the function itself returned, until `set` has changed it.
  result?: SwiftHookResult;
  outArgDecoders: ParamDecoder<SwiftHookValue>[];
  retTypeDecoder?: ResolvedDecoder<SwiftHookValue>;
  stackTrace: HookStackTrace;
  endSameHookCall?: () => void;
};

type Specialization = { swiftType?: string; typeMap: ReadonlyMap<string, string> };

// `A` is the type that implements the protocol, and `A1` the first type parameter of the method.
function specializeProtocolCode({ protocolCode, signature }: SwiftHook, context: InvocationContext): Specialization {
  const { generics } = context as InvocationContext & { generics: readonly Metadata[] };
  const [self, ...own] = generics.map(nameOfType);
  const typeMap = new Map([["A", self], ...own.map((name, i): [string, string] => [genericParamName(1, i), name])]);
  for (const name of associatedTypesIn([...signature.argTypeNames, signature.retTypeName].join())) {
    const associated = associatedTypeOf(generics[0], protocolCode!.protocol, name.slice("A.".length));
    if (associated) typeMap.set(name, nameOfType(associated));
  }
  return { typeMap };
}

function createGenericSpecializer(
  hook: SwiftHook,
  shape: SwiftGenericShape,
  inArgDecoders: ParamDecoder<SwiftHookValue>[],
  outArgDecoders: ParamDecoder<SwiftHookValue>[],
  retTypeDecoder?: ResolvedDecoder<SwiftHookValue>,
): (context: InvocationContext) => SpecializedSwiftCall | undefined {
  const cache = new Map<string, SpecializedSwiftCall>();
  const { thrownTypeName } = hook.signature;
  const specializeParamDecoders = (decoders: ParamDecoder<SwiftHookValue>[], typeMap: ReadonlyMap<string, string>) =>
    decoders.map((paramDecoder) => {
      const param = hook.params[paramDecoder.argIndex];
      if (!mentionsGenericSwiftParam(param.type)) return paramDecoder;
      const { direction: _direction, ...decodable } = param;
      const type = substituteGenericSwiftParams(param.type, typeMap);
      return { ...paramDecoder, decoder: new SwiftDecoderResolver({ ...decodable, type }).resolveDecoder() };
    });

  return (context: InvocationContext) => {
    const typeArguments = readRuntimeTypeArguments(context);
    if (!typeArguments || typeArguments.length === 0) return undefined;
    const cacheKey = typeArguments.join("|");
    let specialized = cache.get(cacheKey);
    if (!specialized) {
      const built = hook.protocolCode ? specializeProtocolCode(hook, context) : buildGenericSpecialization(hook.codeType, shape, typeArguments);
      if (!built) return undefined;
      specialized = {
        codeType: built.swiftType,
        ...(thrownTypeName &&
          mentionsGenericSwiftParam(thrownTypeName) && { thrownTypeName: substituteGenericSwiftParams(thrownTypeName, built.typeMap) }),
        inArgDecoders: specializeParamDecoders(inArgDecoders, built.typeMap),
        outArgDecoders: specializeParamDecoders(outArgDecoders, built.typeMap),
        retTypeDecoder:
          hook.returns && mentionsGenericSwiftParam(hook.returns.type)
            ? new SwiftDecoderResolver({ ...hook.returns, type: substituteGenericSwiftParams(hook.returns.type, built.typeMap) }).resolveDecoder()
            : retTypeDecoder,
      };
      cache.set(cacheKey, specialized);
    }
    return specialized;
  };
}

export class SwiftHookManager extends HookManager<SwiftHookDeclaration, SwiftHook, SwiftHookValue> {
  private readonly installedHooks = new Map<SwiftHook, InstalledSwiftHook>();
  private readonly hookIndex = new HookedCodeIndex<SwiftHook>("swift");
  private readonly sameHookGroups = new WeakMap<SwiftHookDeclaration, Map<string, SwiftSameHookCalls>>();
  private readonly listeners = new FunctionListeners<unknown[], SwiftLeaveResult, InstalledSwiftHook>((address, callbacks, installedHook, hooks) =>
    attachSwiftHook(
      address,
      mangledSymbolAt(address, installedHook.hook),
      installedHook.hook.signature,
      {
        onEnter: callbacks.onEnter,
        onLeave: callbacks.onLeave
          ? function (retval, thrown) {
              callbacks.onLeave!.call(this, { retval, thrown });
            }
          : undefined,
      },
      {
        isGeneric: installedHook.specialize !== undefined,
        protocolCode: installedHook.hook.protocolCode,
        dropsCall: (context) => dropsCallForAll(hooks(), context),
      },
    ),
  );

  protected resolveDecoder(decodable: Decodable): ResolvedDecoder<SwiftHookValue> {
    return new SwiftDecoderResolver(decodable).resolveDecoder();
  }

  async resolveHooks(
    declarations: SwiftHookDeclaration[],
    source?: string,
    laterHooks?: LaterHooks<SwiftHook[]>,
  ): Promise<Resolution<SwiftHook[] | null>[]> {
    logger.info(
      `Resolving ${plural(declarations.length, "Swift hook")} in ${plural(new Set(declarations.map((h) => h.swiftType)).size, "type")}${fromSource(source)}`,
    );

    if (!(await isSwiftAvailable())) {
      logger.warn(`The Swift runtime isn't available: ${plural(declarations.length, "Swift hook")} not installed`);
      return declarations.map(() => null);
    }

    forgetMissingTypes();
    const indicesByType = new Map<string, number[]>();
    declarations.forEach((declaration, i) => {
      let list = indicesByType.get(declaration.swiftType);
      if (!list) {
        list = [];
        indicesByType.set(declaration.swiftType, list);
      }
      list.push(i);
    });

    const groups = [...indicesByType.values()].sort((a, b) => groupPriority(declarations, a) - groupPriority(declarations, b));
    const results: Resolution<SwiftHook[] | null>[] = new Array(declarations.length);
    retainSymbolCaches();
    try {
      let sliceStart = Date.now();
      let yieldedBeforeWildcards = false;
      for (let g = 0; g < groups.length; g++) {
        const indices = groups[g];
        const { swiftType } = declarations[indices[0]];
        if (laterHooks && !yieldedBeforeWildcards && swiftType.includes("*")) {
          yieldedBeforeWildcards = true;
          await new Promise<void>((resolve) => setTimeoutOnJsThread(resolve, 0));
          sliceStart = Date.now();
        }
        const lookup = new SwiftTypeLookup(
          swiftType,
          indices.some((index) => declarations[index].includeSubclasses === true),
        );
        const resolutions = lookUpTypes<FoundType, SwiftHook>({
          indices,
          keepMatching: () => lookup.isOpen,
          find: (addedModules) => {
            const found = lookup.find(addedModules);
            if (addedModules && found.size > 0) forgetMissingTypes();
            if (!addedModules && found.size === 0) {
              const hint = objcHint(swiftType) || " Check its name if the app has loaded it already.";
              logger.warn(
                `No loaded Swift type matches '${swiftType}'${fromSource(source)}: its hooks wait until a module that has it loads.${hint}`,
              );
            }
            return found;
          },
          hooksFor: (index, found) => this.hooksFor(declarations[index], lookup, found, source),
          warnNoHooks: (index, found) => {
            const { method } = declarations[index];
            const isProtocol = lookup.protocols.length > 0;
            // Hundreds of modules of iOS can have types that implement a protocol.
            const entries = found.map(({ entry }) => entry).filter(({ module }) => !isProtocol || isInApp(module.base));
            const reason = isMangledSwiftSymbol(method)
              ? ": the symbol isn't loaded, is no method of it or is one of an extension with a `where` clause"
              : strippedReason(entries);
            const types = isProtocol ? `the protocol '${swiftType}' and the types that implement it` : `Swift type '${swiftType}'`;
            logger.warn(`No hookable method of ${types} matches ${method}${reason}${fromSource(source)}`);
          },
          install: (hooks) => this.registerHooks(hooks, source),
          laterHooks,
          // Release large framework symbol tables after late module loads.
          afterModuleLoad: clearSymbolCaches,
        });
        let installedInGroup = 0;
        indices.forEach((index, i) => {
          const resolution = resolutions[i];
          results[index] = resolution;
          if (laterHooks && Array.isArray(resolution) && laterHooks.wanted(index)) {
            installedInGroup += this.registerHooks(resolution, source);
          }
        });
        if (laterHooks && g + 1 < groups.length && (installedInGroup > 0 || Date.now() - sliceStart >= YIELD_AFTER_MS)) {
          await new Promise<void>((resolve) => setTimeoutOnJsThread(resolve, 0));
          sliceStart = Date.now();
        }
      }
    } finally {
      releaseSymbolCaches();
    }
    return results;
  }

  private hooksFor(declaration: SwiftHookDeclaration, lookup: SwiftTypeLookup, found: readonly FoundType[], source?: string): SwiftHook[] {
    if (found.length > MANY_TYPES) {
      const target = describeSwiftTarget(declaration.swiftType, declaration.method);
      logger.info(`Searching ${found.length} types for '${target}': this can take a while${fromSource(source)}`);
    }
    const methods = resolveSwiftMethods(found, lookup, declaration);
    const isProtocol = lookup.protocols.length > 0;
    const named = new Set(lookup.types.map(({ descriptor }) => descriptor.toString()));
    warnAboutManyHooks(
      declaration,
      describeSwiftTarget(declaration.swiftType, declaration.method),
      {
        hooks: methods.length,
        inherited: methods.filter(({ inheritedBy }) => inheritedBy).length,
        overriding: methods.filter(
          ({ owner, inheritedBy, witnessOf = owner }) => !inheritedBy && (isProtocol || !named.has(witnessOf.descriptor.toString())),
        ).length,
      },
      `to hook only the types of the app, name them with a pattern, e.g. 'swiftType: "MyApp.*"'`,
      source,
    );
    if (isProtocol) this.warnAboutStrippedTypes(declaration, found, methods, source);
    return methods.flatMap((resolved) => {
      try {
        return [this.createHook(resolved, declaration)];
      } catch (e) {
        logger.warn(`Skipping '${resolved.method.name}': ${errorMessage(e)}`);
        return [];
      }
    });
  }

  // Next to the types of Apple, those of the app would be missing without a word.
  private warnAboutStrippedTypes(
    { swiftType, method }: SwiftHookDeclaration,
    found: readonly FoundType[],
    methods: readonly ResolvedSwiftMethod[],
    source?: string,
  ): void {
    const hooked = new Set(methods.map(({ witnessOf }) => witnessOf?.descriptor.toString()));
    const types = found.filter(
      ({ entry, by }) =>
        by === "protocol" && !hooked.has(entry.descriptor.toString()) && isInApp(entry.module.base) && !hasSwiftSymbols(entry.module),
    );
    if (types.length === 0) return;
    const names = types.map(({ entry }) => entry.qualifiedName);
    const examples = names.slice(0, 5).join(", ") + (names.length > 5 ? ", ..." : "");
    logger.warn(
      `frooky can't hook ${method} of ${plural(types.length, "type")} of the app that ${types.length === 1 ? "implements" : "implement"} '${swiftType}' (${examples})${strippedReason(types.map(({ entry }) => entry))}${fromSource(source)}`,
    );
  }

  private createHook(
    { method, signature, owner, implementing, swiftType, swiftKind, inheritedBy, witnessOf }: ResolvedSwiftMethod,
    declaration: SwiftHookDeclaration,
  ): SwiftHook {
    const { decoderSettings, settingsByType } = declaration;
    const codeType = owner.qualifiedName;
    const params: Param[] = signature.argTypeNames.map((argTypeName, i) => {
      const declared = declaration.params?.[i];
      const name = declared?.name ?? signature.argLabels[i];
      return {
        type: withoutInout(argTypeName),
        ...(name && { name }),
        direction: declared?.direction ?? (isInout(argTypeName) ? "inout" : "in"),
        ...(settingsByType && { settingsByType }),
        settings: declared?.settings ?? decoderSettings,
      };
    });
    const methodType = method.isStatic ? "static" : "instance";
    const isInit = signature.methodName === "init" || signature.methodName === "__allocating_init";
    const sameHookCalls = sameHookCallsOf(this.sameHookGroups, declaration, `${methodType}:${signature.methodName}`, () => new SwiftSameHookCalls());
    return {
      swiftType,
      swiftKind,
      implementingType: implementing.qualifiedName,
      implementingKind: implementing.kind,
      codeType,
      hasObject: owner.kind === "class" && methodType === "instance" && !isInit,
      ...(inheritedBy && { receivers: new SwiftReceivers(inheritedBy) }),
      ...(inheritedBy && declaration.swiftType.includes("*") && { isTypePattern: true }),
      ...(owner.kind === "protocol" && { protocolCode: protocolCodeOf(owner.descriptor, signature, method.name) }),
      ...(witnessOf && { witnessReceiver: new SwiftTypeReceiver(witnessOf.descriptor) }),
      ...(owner.kind === "class" && methodType === "static" && { classReceiver: new SwiftTypeReceiver(owner.descriptor) }),
      methodName: signature.methodName,
      methodType,
      sameHookCalls,
      methodSymbol: method.name,
      mangledSymbol: method.mangledName,
      address: method.address,
      ...(method.allocatingAddress && { allocatingAddress: method.allocatingAddress }),
      argLabels: signature.argLabels,
      signature,
      params,
      // A method without a return value keeps its `returnFilter`, so that installing the hook fails with the reason.
      ...((!returnsVoid(signature) || declaration.returns?.returnFilter) && {
        returns: {
          type: signature.retTypeName,
          ...(settingsByType && { settingsByType }),
          settings: declaration.returns ?? decoderSettings,
        },
      }),
      ...(signature.throws && { throws: true }),
      ...(signature.isAsync && { isAsync: true }),
      hookSettings: declaration.hookSettings,
      decoderSettings,
    };
  }

  protected installHooks(hooks: SwiftHook[], source?: string): number {
    let countSuccessfulHooks = 0;
    for (const hook of hooks) {
      if (this.installedHooks.has(hook)) {
        countSuccessfulHooks++;
        continue;
      }
      if (this.hasFailed(hook)) continue;
      const target = describeSwiftHook(hook);
      try {
        this.install(hook, target);
      } catch (e) {
        this.reportFailure(hook, `${target} (${hook.methodSymbol})`, e);
        continue;
      }
      const folded = this.otherHooksOnSameFunction(hook).find(
        (other) => other.mangledSymbol !== hook.mangledSymbol || (hook.witnessReceiver && other.implementingType !== hook.implementingType),
      );
      if (folded) {
        logger.warn(`${target} is the same function as ${describeSwiftHook(folded)} (${hook.address}): each call is recorded once per hook.`);
      }
      const throughProtocol = hook.codeType !== hook.implementingType ? ` for calls through ${hook.codeType}` : "";
      logger.info(`Hooked ${target}${throughProtocol}${fromSource(source)}`);
      countSuccessfulHooks++;
    }
    return countSuccessfulHooks;
  }

  unregisterHooks(hooks: SwiftHook[]): void {
    for (const hook of hooks) {
      this.forgetFailure(hook);
      const installedHook = this.installedHooks.get(hook);
      if (!installedHook) continue;
      if (installedHook.attachedPrimary) this.listeners.remove(hook.address, installedHook);
      if (hook.allocatingAddress && installedHook.allocatingHook && installedHook.attachedAllocating) {
        this.listeners.remove(hook.allocatingAddress, installedHook.allocatingHook);
      }
      installedHook.callerFilter?.dispose();
      hook.sameHookCalls?.removeHook();
      this.installedHooks.delete(hook);
      this.hookIndex.delete(hook);
    }
  }

  override crashHookLookup(): HookedCodeIndex<SwiftHook> {
    return this.hookIndex;
  }

  protected override targetOf(hook: SwiftHook): SwiftHookTarget {
    return SwiftHookEvent.targetOf(hook);
  }

  describeInstalledHook(hook: SwiftHook): string | undefined {
    return this.installedHooks.get(hook)?.target;
  }

  otherHooksOnSameFunction(hook: SwiftHook): SwiftHook[] {
    const others = new Set<SwiftHook>();
    for (const address of hookAddresses(hook)) {
      for (const installedHook of this.listeners.hooksAt(address)) {
        if (installedHook.hook !== hook) others.add(installedHook.hook);
      }
    }
    return [...others];
  }

  private install(hook: SwiftHook, target: string): void {
    // One listener reads the arguments for all hooks of a function.
    const other = this.otherHooksOnSameFunction(hook).find(({ signature }) => !takesSameValues(signature, hook.signature));
    if (other) throw new Error(`it is the same function as ${other.methodSymbol}, which takes or returns other values`);
    const argDecoders = this.resolveArgDecoders(hook.params, hook.returns);
    const retTypeDecoder = hook.returns ? this.resolveRetTypeDecoder(hook.returns) : undefined;
    const matchesReturnFilter = this.compileReturnFilter(hook.returns?.settings, retTypeDecoder, returnsVoid(hook.signature));
    const { codeType, methodSymbol, signature, protocolCode } = hook;
    const genericShape = resolveSwiftGenericShape(codeType, methodSymbol, signature.argTypeNames, signature.retTypeName, protocolCode !== undefined);
    const { callerFilter } = hook.hookSettings;
    const installedHook = this.createCallbacks({
      hook,
      target,
      inArgDecoders: argDecoders.in,
      outArgDecoders: argDecoders.out,
      retTypeDecoder,
      matchesReturnFilter,
      changes: planSwiftValueChanges(target, hook.params, hook.returns, hook.signature),
      callerFilter: callerFilter ? new NativeCallerFilter(callerFilter, target) : undefined,
      ...(genericShape && {
        specialize: createGenericSpecializer(hook, genericShape, argDecoders.in, argDecoders.out, retTypeDecoder),
      }),
    });
    const codeSigningRequired = Process.codeSigningPolicy === "required";
    let primaryError: unknown;
    try {
      this.listeners.add(hook.address, installedHook);
      installedHook.attachedPrimary = true;
    } catch (e) {
      primaryError = e;
      if (!hook.allocatingAddress || !installedHook.allocatingHook || !codeSigningRequired) {
        installedHook.callerFilter?.dispose();
        throw e;
      }
    }
    if (hook.allocatingAddress && installedHook.allocatingHook) {
      try {
        this.listeners.add(hook.allocatingAddress, installedHook.allocatingHook);
        installedHook.attachedAllocating = true;
      } catch (e) {
        if (!installedHook.attachedPrimary || !codeSigningRequired) {
          if (installedHook.attachedPrimary) this.listeners.remove(hook.address, installedHook);
          installedHook.callerFilter?.dispose();
          throw primaryError ?? e;
        }
      }
    }
    const attachedAddresses = [
      ...(installedHook.attachedPrimary ? [hook.address] : []),
      ...(installedHook.attachedAllocating && hook.allocatingAddress ? [hook.allocatingAddress] : []),
    ];
    this.installedHooks.set(hook, installedHook);
    hook.sameHookCalls?.addHook();
    this.hookIndex.add(hook, {
      description: target,
      address: attachedAddresses[0] ?? hook.address,
      ranges: attachedAddresses.map((address) => ({ start: address, size: INTERCEPTOR_PATCH_BYTES })),
    });
    if (installedHook.callerFilter) {
      installedHook.callerFilter.report();
      logger.debug(`Caller filter on ${target}: checked in JS, via Swift.Interceptor`);
    }
  }

  private createCallbacks(installedHook: Omit<InstalledSwiftHook, "enter" | "leave" | "dropsCall" | "allocatingHook">): InstalledSwiftHook {
    const hookManager = this;
    const { hook, target } = installedHook;
    const recordsStackTrace = needsStackTrace(hook.hookSettings);
    const classInit = isClassInit(hook);
    let warnedAboutResult = false;
    const { changes } = installedHook;
    const changesArgs = changes.args.length > 0 || changes.memoryIn.length > 0;
    const changesResult = changes.result !== undefined || changes.memoryOut.length > 0;
    const recordsOnLeave =
      changesArgs ||
      hook.isAsync === true ||
      hook.returns !== undefined ||
      hook.throws === true ||
      installedHook.outArgDecoders.length > 0 ||
      classInit;
    const needsLeave = recordsOnLeave || hook.sameHookCalls !== undefined;
    // Release callers invoke `init` directly while unoptimized/vtable callers invoke `__allocating_init`, which may
    // either inline `init` or delegate to it; suppress the `init` that it calls.
    const pendingInnerInit = hook.allocatingAddress ? new Set<string>() : undefined;

    // The one of the hook file, with its type arguments if it is one of the types of the call.
    const hookedTypeOf = (receiver: Receiver | undefined, ...typesOfCall: (string | undefined)[]): string => {
      const named = (hook.isTypePattern && receiver && hook.receivers?.nameFor(receiver.type)) || hook.swiftType;
      return typesOfCall.find((type) => type !== undefined && isSameSwiftType(type, named)) ?? named;
    };
    // Values of one type are taken for the same one, as they have no identity.
    const identityOf = (receiver?: Receiver): string => {
      if (receiver?.object) return String(receiver.object);
      return receiver ? nameOfReceiver(receiver.type).replace(/<.*>$/, "") : hook.implementingType;
    };

    const buildHooks = (isAllocatingEntry: boolean): Pick<InstalledSwiftHook, "enter" | "leave" | "dropsCall" | "changeArgs" | "changeResult"> => {
      const isFiltered = ({ returnAddress, context }: InvocationContext) =>
        (installedHook.callerFilter !== undefined && !installedHook.callerFilter.matches(returnAddress)) ||
        (hook.witnessReceiver !== undefined && !hook.witnessReceiver.isTypeOf(typeRegisterOf(hook, context))) ||
        (hook.receivers !== undefined && !isWanted(receiverOf(hook, context)));
      const isWanted = (receiver?: Receiver) => receiver !== undefined && hook.receivers!.nameFor(receiver.type) !== undefined;
      // `enter` has to see an `init` that `__allocating_init` called, whoever its caller is.
      const isInnerInit = (context: InvocationContext) => pendingInnerInit !== undefined && pendingInnerInit.has(callerKeyOf(hook, context) ?? "");
      const dropsCall = (context: InvocationContext) => isFiltered(context) && (isAllocatingEntry || !isInnerInit(context));

      const enter = (context: InvocationContext, args: unknown[]): SwiftHookCall | undefined => {
        if (!isAllocatingEntry && pendingInnerInit?.delete(callerKeyOf(hook, context) ?? "")) return undefined;
        if (isFiltered(context)) {
          countFilteredCall(hook);
          return undefined;
        }
        // The initializer of a class returns the object.
        const receiver = receiverOf(hook, context.context);
        // Most hooks have one method, and reading the thread and the stack pointer takes longer than this check.
        const sameHookCalls = hook.sameHookCalls?.canDelegate ? hook.sameHookCalls : undefined;
        const instance = sameHookCalls && !classInit ? identityOf(receiver) : undefined;
        if (sameHookCalls?.isInner(hook, context, instance)) {
          countFilteredCall(hook);
          return undefined;
        }
        const tid = enterHookCode();
        if (tid === undefined) {
          countUnrecordedCall(hook);
          return undefined;
        }
        try {
          const logTarget = hookManager.callLogTarget(target);
          const specialized = installedHook.specialize?.(context);
          const inArgDecoders = specialized ? specialized.inArgDecoders : installedHook.inArgDecoders;
          const argsIn = inArgDecoders.length > 0 ? hookManager.decodeArgs(args, inArgDecoders, logTarget) : [];
          const stackTrace = recordsStackTrace
            ? hookManager.stackTrace.build(hook.hookSettings, {
                ctx: context.context,
                unsafeContext: detectUnsafeContext(context.context),
                isJavaHook: false,
              })
            : EMPTY_STACK_TRACE;
          const endSameHookCall = sameHookCalls?.begin(hook, context, instance);
          const receiverType = receiver && nameOfReceiver(receiver.type);
          const swiftType = hookedTypeOf(receiver, specialized?.codeType, receiverType);
          const call: SwiftHookCall = {
            logTarget,
            swiftType,
            thrownTypeName: specialized?.thrownTypeName,
            objectId: receiver?.object && String(receiver.object),
            objectClass: otherType(receiverType ?? specialized?.codeType ?? hook.implementingType, swiftType),
            args,
            argsIn,
            inArgDecoders,
            outAddresses: addressesOf(context.context, changes.memoryOut),
            outArgDecoders: specialized ? specialized.outArgDecoders : installedHook.outArgDecoders,
            retTypeDecoder: specialized ? specialized.retTypeDecoder : installedHook.retTypeDecoder,
            stackTrace,
            endSameHookCall,
          };
          if (recordsOnLeave) {
            if (isAllocatingEntry) pendingInnerInit!.add(callKeyOf(hook, context));
            return call;
          }
          hookManager.leave(installedHook, call, undefined, false);
          return endSameHookCall ? call : undefined;
        } catch (e) {
          hookManager.reportHookError(hook, e, `Decoder error during 'onEnter' argument decoding of ${target}`);
        } finally {
          leaveHookCode(tid);
        }
        return undefined;
      };

      const leave = (context: InvocationContext, { retval, thrown }: SwiftLeaveResult, call: SwiftHookCall) => {
        call.endSameHookCall?.();
        if (isAllocatingEntry) pendingInnerInit!.delete(callKeyOf(hook, context));
        if (!recordsOnLeave) return;
        const tid = enterHookCode();
        if (tid === undefined) return;
        try {
          if (retval === UNOBSERVABLE_RESULT) {
            if (!warnedAboutResult) {
              warnedAboutResult = true;
              logger.warn(
                `Calls of ${target} are ${installedHook.matchesReturnFilter ? "dropped by its returnFilter" : "recorded without their result"} if code awaits them that wasn't prepared with gum-graft, e.g. a library of iOS`,
              );
            }
            hookManager.leave(installedHook, { ...call, outArgDecoders: [] }, undefined, false);
            return;
          }
          if (thrown !== undefined) {
            hookManager.leave(installedHook, call, undefined, false, { ...thrown, ...(call.thrownTypeName && { type: call.thrownTypeName }) });
            return;
          }
          hookManager.leave(installedHook, call, retval, hook.returns !== undefined, undefined, changesResult);
        } finally {
          leaveHookCode(tid);
        }
      };

      const reportError = (what: string) => (e: unknown) => hookManager.reportHookError(hook, e, `Error during 'set' of ${what} of ${target}`);
      return {
        dropsCall,
        enter,
        ...(needsLeave && { leave }),
        ...(changesArgs && { changeArgs: guardHookCode(hookManager.changeArgs.bind(hookManager, installedHook), reportError("the arguments")) }),
        ...(changesResult && { changeResult: guardHookCode(hookManager.changeResult.bind(hookManager, installedHook), reportError("the result")) }),
      };
    };

    const primary = buildHooks(false);
    const allocatingHook: InstalledSwiftHook | undefined = hook.allocatingAddress ? { ...installedHook, ...buildHooks(true) } : undefined;
    return { ...installedHook, ...primary, ...(allocatingHook && { allocatingHook }) };
  }

  private leave(
    installedHook: Omit<InstalledSwiftHook, "enter" | "leave" | "dropsCall">,
    call: SwiftHookCall,
    returnValue: SwiftHookValue,
    hasReturnValue: boolean,
    exception?: DecodedException,
    waitsForSet = false,
  ): void {
    const { hook, target, matchesReturnFilter } = installedHook;
    const { outArgDecoders, retTypeDecoder } = call;
    // The method threw, or its result can't be observed.
    if (matchesReturnFilter && !hasReturnValue) {
      countFilteredCall(hook);
      return;
    }
    let decodedRetValue: DecodedValue | undefined;
    if (returnsVoid(hook.signature) && exception === undefined) decodedRetValue = VOID_RETURN_VALUE;
    if (retTypeDecoder && hasReturnValue) {
      try {
        decodedRetValue = this.decodeReturnValue(retTypeDecoder, returnValue, call.logTarget, matchesReturnFilter);
      } catch (e) {
        this.reportHookError(hook, e, `Decoder error during return value decoding of ${target}`);
        return;
      }
    }
    const decodedArgs: DecodedArgs = { in: call.argsIn, out: [] };
    if (outArgDecoders.length > 0) {
      try {
        decodedArgs.out = this.decodeArgs(call.args, outArgDecoders, call.logTarget, hasReturnValue ? returnValue : undefined);
      } catch (e) {
        this.reportHookError(hook, e, `Decoder error during 'onLeave' argument decoding of ${target}`);
        return;
      }
    }
    const objectId =
      call.objectId ?? (exception === undefined && isClassInit(hook) ? returnedObjectId(returnValue, retTypeDecoder?.declaredType) : undefined);
    // Of an initializer.
    if (objectId !== undefined && call.objectId === undefined) call.objectClass = otherType(nameOfReceiver(classOf(ptr(objectId))), call.swiftType);
    if (waitsForSet) call.result = { objectId, args: decodedArgs, returned: decodedRetValue, returnValue };
    else this.record(hook, call, { objectId, args: decodedArgs, returned: decodedRetValue }, exception);
  }

  private record(hook: SwiftHook, call: SwiftHookCall, { objectId, args, returned }: SwiftHookResult, exception?: DecodedException): void {
    const event = new SwiftHookEvent(hook, call.swiftType, objectId, args, returned, call.stackTrace, exception, call.objectClass);
    this.frookyAgent.addEventToLog(event, hook);
  }

  private changeArgs({ changes }: Pick<InstalledSwiftHook, "changes">, { context }: InvocationContext, _args: unknown[], call: SwiftHookCall): void {
    // The hooks of a call share the array.
    call.args = [...call.args];
    for (const { paramIndex, value, writes } of changes.args) {
      writeRegisters(context, writes);
      call.args[paramIndex] = value;
    }
    writeMemory(changes.memoryIn, addressesOf(context, changes.memoryIn));
    call.argsIn = this.withChangedArgs(call.argsIn, call.inArgDecoders, call.args, call.logTarget, changes.changedIn);
  }

  private changeResult(
    { hook, changes }: Pick<InstalledSwiftHook, "hook" | "changes">,
    { context }: InvocationContext,
    _result: SwiftLeaveResult,
    call: SwiftHookCall,
  ): void {
    const { result } = call;
    if (!result) return;
    writeMemory(changes.memoryOut, call.outAddresses);
    const args = {
      in: result.args.in,
      out: this.withChangedArgs(result.args.out ?? [], call.outArgDecoders, call.args, call.logTarget, changes.changedOut, result.returnValue),
    };
    let { returned } = result;
    if (changes.result) {
      const { value } = changes.result;
      writeResult(context, changes.result);
      const what = this.returnValueTarget(call.logTarget);
      const { retTypeDecoder } = call;
      if (returned && retTypeDecoder) returned = this.withDecodedSetValue(returned, () => this.decodeValue(retTypeDecoder, value, what), what);
    }
    this.record(hook, call, { ...result, args, returned });
  }
}
