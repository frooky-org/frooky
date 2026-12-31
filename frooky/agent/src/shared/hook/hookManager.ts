import { takeDecodedText } from "../decoders/framework/decodedText";
import type { AgentContext } from "./agentContext";
import type { ResolvedDecoder } from "../decoders/framework/decoderChain";
import type { Decodable, Direction, Param, RetType } from "../decoders/framework/decodable";
import type { DecodedValue } from "../decoders/framework/decodedValue";
import { TypedValue } from "../decoders/framework/decodedValue";
import { decodeWithItemBudget } from "../decoders/framework/expansionLimit";
import type { HookTarget } from "../output/frookyOutput";
import type { DecoderSettings } from "../frookySettings";
import type { CrashHookLookup } from "../crashReporter";
import type { DecoderArgRole, DecoderArgValues } from "../decoders/framework/decoderArgs";
import { decoderArgsOf, isNegativeCount, RETURN_VALUE_DECODER_ARG } from "../decoders/framework/decoderArgs";
import { decoderName } from "../decoders/framework/decoderChoice";
import { logger } from "../logger";
import { describeTypedValue, logTypeName } from "../logTypeName";
import type { PlatformStackTrace } from "../platformStackTrace";
import { errorMessage, FilterMismatchError, plural, previewValue } from "../utils";
import type { ArgMatcher } from "./argFilter";
import { compileArgFilter } from "./argFilter";
import type { Hook } from "./hook";
import { countFilteredCall } from "./hook";
import { withSetValue } from "./setValue";

export type ParamDecoder<TValue> = {
  decoder: ResolvedDecoder<TValue>;
  argIndex: number;
  direction: Direction;
  name?: string;
  decoderArgs?: Partial<Record<DecoderArgRole, DecoderArgSource<TValue>>>;
  // If all of them are numbers.
  fixedDecoderArgs?: DecoderArgValues;
  matchesArgFilter?: ArgMatcher;
};

// A number, or the parameter that holds it. Without `index`, the call returns it.
export type DecoderArgSource<TValue> = number | { name: string; index?: number; decoder: ResolvedDecoder<TValue>; negativeMeansTerminated?: boolean };

export type Waiting<T> = { waiting: Promise<T>; waitsFor?: string };

// Sync result if resolved immediately, else a promise settling at targetReady with the result or Waiting.
export type Resolution<T> = T | Promise<T | Waiting<T>>;

// Records the hooks that a manager installed itself: before the Resolution settles, which then is null if no more follow, or after
// it (e.g. of late-loaded modules or class loaders). Indexed by the declarations of resolveHooks(). `onRemoved` registers a cleanup
// callback invoked when the declaration is removed (or right away if already removed).
export type LaterHooks<T extends readonly unknown[]> = {
  wanted: (index: number) => boolean;
  installed: (index: number, hooks: T, hookedCount?: number) => void;
  onRemoved: (index: number, cancel: () => void) => void;
};

export function isWaiting<T>(value: T | Waiting<T>): value is Waiting<T> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && "waiting" in value;
}

function assertSliceable({ type, name, settings }: Param, { isSliceable }: ResolvedDecoder<unknown>): void {
  if (isSliceable) return;
  const target = `${describeTypedValue(type, name)}${settings.decoder ? ` with 'decoder: ${decoderName(settings.decoder)}'` : ""}`;
  throw Error(`'slice' doesn't work on ${target}, only on arrays, buffers and pointers. To shorten the output, use 'maxLength' or 'maxItems'`);
}

export abstract class HookManager<TDeclaration, THook extends Hook, TValue> {
  private callCount = 0;
  // Why hooks couldn't be installed. Another try wouldn't work either.
  private readonly failures = new WeakMap<THook, string>();
  // Of the hooks that are being installed: how many failed for the same reason.
  private readonly failuresByReason = new Map<string, number>();

  constructor(
    protected readonly stackTrace: PlatformStackTrace,
    protected readonly frookyAgent: AgentContext,
  ) {}

  protected abstract resolveDecoder(decodable: Decodable): ResolvedDecoder<TValue>;

  // Returns one Resolution per declaration (index-aligned). Immediate results are uninstalled and registered by the
  // caller; deferred lookups may install synchronously on the loading/app thread before settling, and report other
  // matches via `laterHooks.installed()` without the caller registering them again. Without `laterHooks`, nothing is installed.
  public abstract resolveHooks(
    declarations: TDeclaration[],
    source?: string,
    laterHooks?: LaterHooks<THook[]>,
  ): Promise<Resolution<THook[] | null>[]>;
  // Idempotent: skips hooks already installed by a deferred lookup while still counting them as hooked.
  public registerHooks(hooks: THook[], source?: string): number {
    // Before the first of them can record a call, also when a lookup installs them on a thread of the app.
    this.frookyAgent.tagHooks?.(hooks, source);
    const installed = this.installHooks(hooks, source);
    // E.g. for all subclasses of a class.
    for (const count of this.failuresByReason.values()) {
      if (count > 1) logger.warn(`Failed to hook ${plural(count - 1, "more method or function", "more methods or functions")} for the same reason`);
    }
    this.failuresByReason.clear();
    return installed;
  }
  protected abstract installHooks(hooks: THook[], source?: string): number;
  public abstract unregisterHooks(hooks: THook[]): void;
  public abstract describeInstalledHook(hook: THook): string | undefined;
  // The fields that name the hooked method or function in the output, or undefined if the hook isn't installed.
  public hookTarget(hook: THook, fridaTypes: boolean): HookTarget | undefined {
    return this.describeInstalledHook(hook) === undefined ? undefined : this.targetOf(hook, fridaTypes);
  }
  protected abstract targetOf(hook: THook, fridaTypes: boolean): HookTarget;
  // The same for a hook that couldn't be installed, and why.
  public failedHook(hook: THook, fridaTypes: boolean): { target: HookTarget; reason: string } | undefined {
    const reason = this.failures.get(hook);
    return reason === undefined ? undefined : { target: this.targetOf(hook, fridaTypes), reason };
  }
  protected hasFailed(hook: THook): boolean {
    return this.failures.has(hook);
  }
  protected reportFailure(hook: THook, target: string, error: unknown): void {
    const reason = errorMessage(error);
    this.failures.set(hook, reason);
    const count = this.failuresByReason.get(reason) ?? 0;
    this.failuresByReason.set(reason, count + 1);
    (count === 0 ? logger.warn : logger.debug)(`Failed to hook ${target}: ${error}`);
  }
  protected forgetFailure(hook: THook): void {
    this.failures.delete(hook);
  }
  public abstract otherHooksOnSameFunction(hook: THook): THook[];
  // Override when hooks modify runtime state that script unload does not revert (e.g. Java replacements, Objective-C swizzles).
  public async prepareDetach(): Promise<void> {}
  // Override when hooks patch or allocate native code so the crash reporter can attribute faults to installed hooks.
  public crashHookLookup(): CrashHookLookup | undefined {
    return undefined;
  }

  protected resolveParamDecoders(params: Param[], returns?: RetType): ParamDecoder<TValue>[] {
    return params.map((param: Param, paramIndex: number) => {
      const { direction, ...paramDecodable } = param;
      const decoder = this.resolveDecoder(paramDecodable);
      const decoderArgs = this.resolveDecoderArgSources(param, decoder, params, returns);
      const paramDecoder: ParamDecoder<TValue> = {
        decoder,
        argIndex: paramIndex,
        direction: param.direction,
        name: param.name,
        decoderArgs,
        fixedDecoderArgs: decoderArgs && Object.values(decoderArgs).every((source) => typeof source === "number") ? decoderArgs : undefined,
        matchesArgFilter: param.settings.argFilter && compileArgFilter(param.settings.argFilter, decoder.filterConstants),
      };
      if (logger.isEnabled("debug")) {
        logger.debug(
          `Decoder for param '${logTypeName(param.type)} ${param.name}' resolved: ${JSON.stringify({ ...paramDecoder, decoder: paramDecoder.decoder.decoderName, settings: param.settings }, null, 2)}`,
        );
      }
      return paramDecoder;
    });
  }

  protected reportHookError(hook: THook, e: unknown, message: string): void {
    if (e instanceof FilterMismatchError) countFilteredCall(hook);
    else logger.error(`${message}: ${e}`);
    // No event has what was decoded for this call.
    takeDecodedText();
  }

  protected resolveArgDecoders(params: Param[] | undefined, returns?: RetType): { in: ParamDecoder<TValue>[]; out: ParamDecoder<TValue>[] } {
    if (!params) return { in: [], out: [] };
    const argDecoders = this.resolveParamDecoders(params, returns);
    return {
      in: argDecoders.filter((argDecoder) => argDecoder.direction === "in" || argDecoder.direction === "inout"),
      out: argDecoders
        .filter((argDecoder) => argDecoder.direction === "out" || argDecoder.direction === "inout")
        // The callee may change an inout argument, so only its value on entry decides whether the call is recorded.
        .map((argDecoder) => (argDecoder.direction === "inout" ? { ...argDecoder, matchesArgFilter: undefined } : argDecoder)),
    };
  }

  private resolveDecoderArgSources(
    param: Param,
    decoder: ResolvedDecoder<TValue>,
    params: Param[],
    returns: RetType | undefined,
  ): ParamDecoder<TValue>["decoderArgs"] {
    const decoderArgs = decoderArgsOf(param.settings);
    if (Object.keys(decoderArgs).length === 0) return undefined;
    assertSliceable(param, decoder);
    const sources: Partial<Record<DecoderArgRole, DecoderArgSource<TValue>>> = {};
    for (const [role, value] of Object.entries(decoderArgs) as [DecoderArgRole, string | number][]) {
      const setting = `'slice.${role}: ${value}' of param '${param.name ?? logTypeName(param.type)}'`;
      if (typeof value === "number") {
        sources[role] = value;
      } else if (value === RETURN_VALUE_DECODER_ARG) {
        if (param.direction !== "out") throw Error(`${setting} needs 'direction: out', as the return value only exists after the call`);
        if (!returns || returns.type === "void") throw Error(`${setting} needs a return value, which a native hook declares with 'returns'`);
        sources[role] = { name: value, decoder: this.countDecoder(returns, setting, "the return value") };
      } else {
        const index = params.findIndex((p) => p.name === value);
        if (index === -1) throw Error(`${setting} names no parameter of the hook`);
        if (params.some((p, i) => i > index && p.name === value)) throw Error(`${setting} names several parameters of the hook`);
        const countDecoder = this.countDecoder(params[index], setting, `'${value}'`);
        if (countDecoder.countIn === "pointee" && params[index].direction === "out" && param.direction !== "out") {
          throw Error(`${setting} needs 'direction: out' too, as only the call fills what '${value}' points to`);
        }
        // The caller of a C API passes e.g. -1 for text up to its terminator. A negative length from the callee is an error.
        const negativeMeansTerminated = role === "length" && param.direction === "in" && decoder.isTerminatedText;
        sources[role] = { name: value, index, decoder: countDecoder, negativeMeansTerminated };
      }
    }
    return sources;
  }

  // Without the decoders that the value and `types` name, which can show the number as text, and without a `slice` of its own.
  private countDecoder({ type, types, settings }: Decodable, setting: string, what: string): ResolvedDecoder<TValue> {
    const decoder = this.resolveDecoder({ type, types, settings: { ...settings, decoder: undefined, slice: undefined } });
    if (!decoder.countIn) throw Error(`${setting} needs an integer, but ${what} has the type ${logTypeName(type)}`);
    return decoder;
  }

  protected resolveRetTypeDecoder(returns: RetType): ResolvedDecoder<TValue> {
    return this.resolveDecoder(returns);
  }

  // Throws for a function without a return value, of which the filter would never record a call.
  protected compileReturnFilter(
    settings: DecoderSettings | undefined,
    decoder: ResolvedDecoder<TValue> | undefined,
    returnsVoid: boolean,
  ): ArgMatcher | undefined {
    if (!settings?.returnFilter) return undefined;
    if (returnsVoid) throw Error("it has a 'returnFilter', but returns no value");
    return compileArgFilter(settings.returnFilter, decoder?.filterConstants);
  }

  // Host colors debug logs by `[call N]` since other calls interleave between onEnter and onLeave.
  protected callLogTarget(target: string): string {
    return logger.isEnabled("debug") ? `[call ${++this.callCount}] ${target}` : target;
  }

  protected returnValueTarget(logTarget: string): string {
    return logger.isEnabled("debug") ? `${logTarget} return value` : logTarget;
  }

  protected decodeValue(decoder: ResolvedDecoder<TValue>, value: TValue, what: string, args?: DecoderArgValues): DecodedValue {
    const decodedValue = decodeWithItemBudget(decoder, value, args);
    if (logger.isEnabled("debug")) {
      logger.debug(`Decoded ${what} (${logTypeName(decoder.declaredType)}, ${decoder.decoderName}): ${previewValue(decodedValue.value)}`);
    }
    return decodedValue;
  }

  // Throws FilterMismatchError if the value fails the returnFilter.
  protected decodeReturnValue(decoder: ResolvedDecoder<TValue>, value: TValue, logTarget: string, matchesReturnFilter?: ArgMatcher): DecodedValue {
    const decodedValue = this.decodeValue(decoder, value, this.returnValueTarget(logTarget));
    if (matchesReturnFilter && !matchesReturnFilter(decodedValue.value)) throw FilterMismatchError.INSTANCE;
    return decodedValue;
  }

  // Decodes the arguments with an argFilter first, so that a dropped call doesn't decode the others. Throws
  // FilterMismatchError if one fails its filter. `returnValue` is what the call itself returned, for a `slice` with `$ret`.
  // `filteredArgs` are those that decodeFilteredArgs() has decoded already.
  protected decodeArgs(
    args: TValue[],
    paramDecoders: ParamDecoder<TValue>[],
    target: string = "hook",
    returnValue?: TValue,
    filteredArgs = this.decodeFilteredArgs(args, paramDecoders, target, returnValue),
  ): DecodedValue[] {
    const decodedArgs: DecodedValue[] = [];
    for (let i = 0; i < paramDecoders.length; i++) {
      decodedArgs.push(filteredArgs?.[i] ?? this.decodeArg(args, paramDecoders[i], target, returnValue));
    }
    return decodedArgs;
  }

  // The decoded arguments with an argFilter, by the index of their decoder, or undefined if none has one.
  protected decodeFilteredArgs(
    args: TValue[],
    paramDecoders: ParamDecoder<TValue>[],
    target: string,
    returnValue?: TValue,
  ): (DecodedValue | undefined)[] | undefined {
    let filteredArgs: (DecodedValue | undefined)[] | undefined;
    for (let i = 0; i < paramDecoders.length; i++) {
      const { matchesArgFilter } = paramDecoders[i];
      if (!matchesArgFilter) continue;
      const decodedValue = this.decodeArg(args, paramDecoders[i], target, returnValue);
      if (!matchesArgFilter(decodedValue.value)) throw FilterMismatchError.INSTANCE;
      (filteredArgs ??= new Array(paramDecoders.length))[i] = decodedValue;
    }
    return filteredArgs;
  }

  protected decodeArg(args: TValue[], paramDecoder: ParamDecoder<TValue>, target: string, returnValue?: TValue): DecodedValue {
    const { decoder, argIndex, name, decoderArgs, fixedDecoderArgs } = paramDecoder;
    const param = logger.isEnabled("debug") ? `${target} param #${argIndex}${name ? ` '${name}'` : ""}` : target;
    const decoderArgValues = fixedDecoderArgs ?? (decoderArgs && this.decodeDecoderArgs(decoderArgs, args, param, returnValue));
    return this.decodeValue(decoder, args[argIndex], param, decoderArgValues);
  }

  // The app already has the new value, so the event keeps the original one if the new one can't be decoded.
  protected withDecodedSetValue<T extends DecodedValue>(decoded: T, decode: () => DecodedValue, what: string): T {
    let setDecoded: DecodedValue | undefined;
    try {
      setDecoded = decode();
    } catch (e) {
      logger.debug(`Failed to decode the set value of ${what}: ${errorMessage(e)}`);
    }
    return withSetValue(decoded, setDecoded);
  }

  // Decodes the arguments that `set` changed again. Takes all arguments, because a `slice` reads the length from another one.
  protected withChangedArgs(
    decoded: DecodedValue[],
    paramDecoders: readonly ParamDecoder<TValue>[],
    args: TValue[],
    logTarget: string,
    changedParams: ReadonlySet<number>,
    returnValue?: TValue,
  ): DecodedValue[] {
    return decoded.map((value, index) => {
      const paramDecoder = paramDecoders[index];
      if (!paramDecoder || !changedParams.has(paramDecoder.argIndex)) return value;
      return this.withDecodedSetValue(
        value,
        () => this.decodeArg(args, paramDecoder, logTarget, returnValue),
        `${logTarget} param #${paramDecoder.argIndex}`,
      );
    });
  }

  private decodeDecoderArgs(
    sources: Partial<Record<DecoderArgRole, DecoderArgSource<TValue>>>,
    args: TValue[],
    param: string,
    returnValue?: TValue,
  ): DecoderArgValues {
    const values: DecoderArgValues = {};
    for (const [role, source] of Object.entries(sources) as [DecoderArgRole, DecoderArgSource<TValue>][]) {
      if (typeof source === "number") {
        values[role] = source;
        continue;
      }
      const { name, index, decoder, negativeMeansTerminated } = source;
      const count = index === undefined ? returnValue : args[index];
      const what = logger.isEnabled("debug") ? `'slice.${role}: ${name}' of ${param}` : param;
      const decoded = count === undefined ? undefined : this.decodeValue(decoder, count, what).value;
      // E.g. of an Integer in an Object.
      const value = decoded instanceof TypedValue ? decoded.value : decoded;
      if (!(negativeMeansTerminated && isNegativeCount(value))) values[role] = value;
    }
    return values;
  }
}
