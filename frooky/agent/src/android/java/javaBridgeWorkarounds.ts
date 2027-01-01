import Java from "frida-java-bridge";
import {
  getApi,
  getArtMethodSpec,
  getArtThreadFromEnv,
  getArtThreadSpec,
  makeArtClassLoaderVisitor,
  makeArtClassVisitor,
  withAllArtThreadsSuspended,
  withRunnableArtThread,
} from "frida-java-bridge/lib/android.js";
// @ts-expect-error The module has no type declarations.
import Env from "frida-java-bridge/lib/env.js";
import { cachedByObject, lazy } from "../../shared/cache";
import { PRIMITIVE_NAMES, toFridaTypeName } from "../../shared/input/inputJavaNames";
import { logger } from "../../shared/logger";
import { runAsHookCode } from "../../shared/hook/hookCodeGuard";
import type { CallCounts } from "../../shared/hook/retiredCalls";
import { RetiredCalls } from "../../shared/hook/retiredCalls";
import { areStacksRead, currentStackNumber } from "../androidStackTrace";
import { forgetMethods } from "./javaCallerFilter";
import { classFactoryOf } from "./javaClassFactories";
import type { JniEnv } from "./jni";
import { jniFunctions, readJavaString } from "./jni";

declare module "frida-java-bridge/lib/android.js" {
  export function getArtMethodSpec(vm: Java.VM): { size: number; offset: { jniCode: number; quickCode: number; accessFlags: number } };
  export function getArtThreadFromEnv(env: Java.Env): NativePointer;
  export function getArtThreadSpec(vm: Java.VM): { offset: { managedStack: number } };
  export function withRunnableArtThread(vm: Java.VM, env: Java.Env, fn: (thread: NativePointer) => void): void;
  export function withAllArtThreadsSuspended(fn: () => void): void;
  export function makeArtClassVisitor(visit: (klass: NativePointer) => boolean): ArtVisitor;
  export function makeArtClassLoaderVisitor(visit: (loader: NativePointer) => void): ArtVisitor;
  type ArtVisitor = NativePointer | { handle: NativePointer };
}

// Numbered workarounds for what only frida-java-bridge and frida-gum can really solve, as the basis of pull requests.
// Remove each section once upstream has it. Keep each `Issue N` block self-contained (upstream file/function, cause or
// need, and `Upstream PR` where applicable).
// `Gain` is the time with the public functions of the bridge and with the workaround: medians of 7 rounds in a loop, with
// QuickJS, on an ARM64 emulator and, in brackets, an x86_64 one (Android 16).
// General bugs, which a plain Frida script has too. Everybody profits from their pull requests, so these come first, in this order:
//   - Issue 1: Abort if a constructor or method has a parameter of a class that the app doesn't have
//   - Issue 2: Wrong names of the array types that methods with generic parameters return
//   - Issue 3: Hooked constructors of inner classes with a generic parameter don't run
//   - Issue 4: Abort if a hooked method throws an exception without a text
//   - Issue 5: Crash of ART's compiler or stack overflow when hooking intrinsics or precompiled methods on Android 15+
//   - Issue 6: LinearAlloc UFFD SIGBUS stolen by GumExceptor on Android 15+ MarkCompact GC
//   - Issue 7: Dangling `method.implementation` (`this._r`) when `ArtMethodMangler.replace()` throws
//   - Issue 8: Abort if methods return objects faster than Frida deletes their references
//   - Issue 9: Strings with a NUL character or half a surrogate pair cut or swallowed by a hook
//   - Issue 10: Deadlock in `Java.enumerateLoadedClassesSync()` with `DefineClass()` and MarkCompact GC on Android 15+
//   - Issue 11: Abort in `Java.enumerateClassLoaders()` while a garbage collection suspends the threads
//   - Issue 12: Stack overflow in the first call of a method of a class while a method that the bridge uses for it is hooked
//   - Issue 13: `ClassNotFoundException` for an array that a method of `.class` returns, in some class loaders
//     - Upstream PR: https://github.com/frida/frida-java-bridge/pull/431 (partly)
//   - Issue 14: Crash when first hook attaches GC listeners mid-`ConcurrentCopying` cycle
//   - Issue 15: Crash of a thread that calls Java code while a hook is installed or removed
// General bugs that have a pull request already:
//   - Issue 16: Crash when the bridge uses an array class on Android 16 QPR2 (API 36.1)
//     - Upstream PR: https://github.com/frida/frida-java-bridge/pull/433
//   - Issue 17: Crash after a thread suspension while the JVMTI plugin loads on arm64
//     - Upstream PR: https://github.com/frida/frida-java-bridge/pull/427
//   - Issue 18: Corrupted prologue when multiple methods share one AOT `quickCode` trampoline
//     - Upstream PR: https://github.com/frida/frida-java-bridge/pull/428
//   - Issue 19: Crash of a thread that is still in a replacement after it was reverted
//     - Upstream PR: https://github.com/frida/frida-java-bridge/pull/415 (partly)
//   - Issue 20: Hooks of static methods lost on arm64 when ART marks their class as visibly initialized
//     - Upstream PR: https://github.com/frida/frida-java-bridge/pull/388 (partly)
//     - Upstream PR: https://github.com/frida/frida-java-bridge/pull/432 (partly)
// Bugs that only matter for frooky, as a plain script doesn't get there with the public functions:
//   - Issue 21: Hooks installed before ART verifies a class lost on Android 12+
//     - Upstream PR: https://github.com/frida/frida-java-bridge/pull/432
// Not bugs, but additions for frooky. The bridge works as designed:
//   - Issue 22: Find the overloads that only a superclass declares
//   - Issue 23: Get the JNI ids of fields and methods, also of hidden fields
//   - Issue 24: Wrap an object or an array without a global reference
//   - Issue 25: Read the memory of Java objects in ART's runnable thread state
//   - Issue 26: Read an array of objects after the call that it was passed to
//   - Issue 27: Install the first hook in less time
//   - Issue 28: Use a class without running its static initializer
//     - Upstream PR: https://github.com/frida/frida-java-bridge/pull/424
//   - Issue 29: Tell in a hook of a native function whether ART can walk the Java stack

const kAccNative = 0x0100;
// Above these bits, an intrinsic's access flags store its intrinsic ordinal.
const ACCESS_FLAGS_MASK = 0xffff;
const kAccPreCompiled = 0x00800000;
const kAccCompileDontBother = 0x02000000;
const kAccIntrinsic = 0x80000000;
const kAccPublicApi = 0x10000000;
// ART dispatches signature-polymorphic native methods by intrinsic, so they must stay intrinsics.
const SIGNATURE_POLYMORPHIC_CLASSES = new Set(["java.lang.invoke.MethodHandle", "java.lang.invoke.VarHandle"]);

// frida-java-bridge's ArtMethodMangler, stored as `_m` on the replacement implementation.
type ArtQuickCodeInterceptor = { quickCodeAddress: NativePointer };
type ArtMethodMangler = {
  hookedMethodId?: NativePointer;
  replacementMethodId?: NativePointer | null;
  originalMethod?: { accessFlags?: number; quickCode?: NativePointer } | null;
  interceptor?: ArtQuickCodeInterceptor | null;
};
type ArtClassLinkerTrampolines = {
  quickGenericJniTrampoline?: NativePointer;
  quickToInterpreterBridgeTrampoline?: NativePointer;
  quickResolutionTrampoline?: NativePointer;
};
type ArtHookApi = {
  flavor?: string;
  vm?: NativePointer;
  artRuntime?: NativePointer;
  isUserfaultfdGcActive?: boolean;
  artClassLinker?: ArtClassLinkerTrampolines;
  artQuickResolutionTrampoline?: NativePointer;
  artQuickToInterpreterBridge?: NativePointer;
  artNterpEntryPoint?: NativePointer | null;
  "art::jni::JniIdManager::DecodeMethodId"?: (jniIdManager: NativePointer, methodId: NativePointer) => NativePointer;
};
type KnownMethodPointers = { hookedMethodId: NativePointer; replacementMethodId?: NativePointer };

function manglerOf(method: Java.Method): ArtMethodMangler | undefined {
  return (method.implementation as { _m?: ArtMethodMangler } | null)?._m;
}

const UFFD_ART_METHOD_RETRIES = 3;
const knownMethodPointers = new Map<string, KnownMethodPointers>();
// The address of each hooked method by the one of its replacement, as stackMethods() gives them. Also of hooks that were
// removed, as a stack that isn't read yet can have them.
const hookedByReplacement = new Map<number, number>();

export const addressOf = (method: NativePointer): number => Number(method.and("0xffffffffffff"));

// A hooked method is on the stack twice: its replacement, which calls it, and the method itself. Without the call of the
// original, e.g. in a script of the user, the replacement is the only frame of the method.
export function isReplacementOf(method: number, callee: number): boolean {
  return hookedByReplacement.get(method) === callee;
}
let cachedJniIdManager: NativePointer | null | undefined;

function getJniIdManager(api: ArtHookApi): NativePointer | null {
  if (cachedJniIdManager !== undefined) return cachedJniIdManager;
  const { vm, artRuntime } = api;
  if (!vm || !artRuntime) return (cachedJniIdManager = null);
  const pointerSize = Process.pointerSize;
  const startOffset = pointerSize === 4 ? 200 : 384;
  const endOffset = startOffset + 100 * pointerSize;
  for (let offset = startOffset; offset !== endOffset; offset += pointerSize) {
    if (artRuntime.add(offset).readPointer().equals(vm)) {
      const manager = artRuntime.add(offset - pointerSize).readPointer();
      return (cachedJniIdManager = manager.isNull() ? null : manager);
    }
  }
  return (cachedJniIdManager = null);
}

// In debuggable apps on Android 11+, jmethodID has bit 0 set (`JniIdType::kIndices`) and decodes through JniIdManager.
export function resolveArtMethod(method: Java.Method): NativePointer | null {
  const handle = method.handle;
  if (handle.isNull()) return null;
  if (handle.and(1).isNull()) return handle;
  const known = knownMethodPointers.get(handle.toString());
  if (known) return known.hookedMethodId;
  const api = getApi() as ArtHookApi | null;
  const decodeMethodId = api?.["art::jni::JniIdManager::DecodeMethodId"];
  const jniIdManager = api ? getJniIdManager(api) : null;
  if (!decodeMethodId || !jniIdManager) return null;
  const decoded = decodeMethodId(jniIdManager, handle);
  return decoded.isNull() ? null : decoded;
}

const memcpy = lazy(
  () =>
    new NativeFunction(Module.getGlobalExportByName("memcpy"), "pointer", ["pointer", "pointer", "size_t"], {
      exceptions: "propagate",
      scheduling: "exclusive",
    }),
);

// Lets ART handle the signal of an access, see issue 6. As hook code, so that a hook on memcpy() doesn't record it.
function copyInNativeCode(destination: NativePointerValue, source: NativePointerValue, size: number): void {
  const copy = memcpy();
  runAsHookCode(() => copy(destination, source, size));
}

// All threads share it, as nobody needs what is in it.
let readBuffer: { address: NativePointer; size: number } | undefined;

// Returns what it has read until the next call.
export function readInNativeCode(address: NativePointer, size: number): NativePointer {
  if (!readBuffer || readBuffer.size < size) readBuffer = { address: Memory.alloc(size), size };
  copyInNativeCode(readBuffer.address, address, size);
  return readBuffer.address;
}

// Issue 1 (frida-java-bridge `lib/class-factory.js`: `makeConstructor()`, `makeMethodFromSpec()`):
//   Symptom: The app aborts with `java_array == null in call to GetArrayLength` if one constructor of a hooked class, or one
//     overload of a hooked method with a generic signature, has a parameter of a class that the app doesn't have, e.g. of an
//     optional library or of a newer Android version.
//   Root cause: `getParameterTypes()` throws `NoClassDefFoundError`, and the bridge asks for the length of its result without
//     checking for an exception.
//   Upstream PR: Call `env.throwIfExceptionPending()` after `getParameterTypes()`, and leave out only this constructor, as
//     `makeMethodFromSpec()` does with an overload. Reported in https://github.com/frida/frida-java-bridge/issues/131 and
//     https://github.com/frida/frida-java-bridge/issues/151.
const getArrayLength: (this: JniEnv, array: NativePointer) => number = Env.prototype.getArrayLength;
Env.prototype.getArrayLength = function (this: JniEnv, array: NativePointer): number {
  if (array.isNull()) this.throwIfExceptionPending();
  return getArrayLength.call(this, array);
};

// Issue 2 (frida-java-bridge `lib/env.js`: `Env.prototype.getArrayTypeName()`):
//   Symptom: Calling a hooked method that has a generic parameter and returns a primitive array, e.g.
//     `int[] convertToIntArray(List<Integer>)`, crashes the app, as its return type is named `[Lint;`.
//   Root cause: The bridge reads the return type with `getGenericReturnType()`, which returns a `GenericArrayType` for every
//     array if the method has a generic signature. `getArrayTypeName()` names it `[L<component>;`, also if the component is
//     a primitive (`[Lint;`) or an array (`[L[Lint;;`).
//   Upstream PR: In `getArrayTypeName()`, return `[` and the component's descriptor, which has `L...;` only for classes.
const getArrayTypeName: (this: unknown, type: NativePointer) => string = Env.prototype.getArrayTypeName;
Env.prototype.getArrayTypeName = function (type: NativePointer): string {
  const name = getArrayTypeName.call(this, type);
  const component = name.match(/^\[L(.+);$/)?.[1];
  if (component === undefined) return name;
  return component.startsWith("[") ? `[${component}` : toFridaTypeName(`${component}[]`);
};

// Issue 3 (frida-java-bridge `lib/class-factory.js`: `makeConstructor()`):
//   Symptom: The constructor of an inner class with a generic parameter, e.g. of `TreeMap.EntryIterator`, doesn't run once it is
//     hooked, and the app goes on with an object whose fields aren't set.
//   Root cause: The bridge reads the parameters of a constructor with `getGenericParameterTypes()`, which leaves out those that
//     the compiler adds: the outer object, and the variables that a local class captures.
//   Upstream PR: Read them with `getParameterTypes()`, as `makeMethodFromSpec()` does for a method.
let constructorMethodIds: { getGenericParameterTypes: NativePointer } | undefined;
Env.prototype.javaLangReflectConstructor = function (this: JniEnv): { getGenericParameterTypes: NativePointer } {
  if (!constructorMethodIds) {
    const constructorClass = this.findClass("java/lang/reflect/Constructor");
    constructorMethodIds = { getGenericParameterTypes: this.getMethodId(constructorClass, "getParameterTypes", "()[Ljava/lang/Class;") };
    jniFunctions(this).deleteLocalRef(this.handle, constructorClass);
  }
  return constructorMethodIds;
};

// Issue 4 (frida-java-bridge `lib/env.js`: `Env.prototype.throwIfExceptionPending()`):
//   Symptom: The app aborts with `java_string == null in call to GetStringChars` if a hooked method throws an exception whose
//     `toString()` returns null or throws.
//   Root cause: The bridge reads the text of each exception without checking whether `toString()` returned one.
//   Upstream PR: Clear what `toString()` threw, and use the name of the class if it returned no text.
type ThrowingEnv = JniEnv & {
  vm: { perform(fn: (env: JniEnv) => void): void };
  exceptionOccurred(): NativePointer;
  deleteLocalRef(reference: NativePointer): void;
  javaLangObject(): { toString: NativePointer };
  getObjectClassName(object: NativePointer): string;
  stringFromJni(string: NativePointer): string;
};

Env.prototype.throwIfExceptionPending = function (this: ThrowingEnv): void {
  const throwable = this.exceptionOccurred();
  if (throwable.isNull()) return;
  this.exceptionClear();
  const reference = this.newGlobalRef(throwable);
  this.deleteLocalRef(throwable);

  const text: NativePointer = this.vaMethod("pointer", [])(this.handle, reference, this.javaLangObject().toString);
  this.exceptionClear();
  const error = new Error(text.isNull() ? this.getObjectClassName(reference) : this.stringFromJni(text)) as Error & { $h: NativePointer };
  this.deleteLocalRef(text);

  error.$h = reference;
  const { vm } = this;
  Script.bindWeak(error, () => vm.perform((env) => env.deleteGlobalRef(reference)));
  throw error;
};

// Issue 5 (frida-java-bridge `lib/android.js`: `ArtMethodMangler.replace()`):
//   Symptom: On Android 16+ (API 36+), hooking an ART intrinsic (e.g. `String.equals`, `Integer.bitCount`) or a
//     `kAccPreCompiled` boot-image method JIT-compiles a recursive stub that overflows the stack on call. On Android 15, a
//     hook on `String.equals()` that is called often ends the app with `SIGSEGV` in ART's JIT compiler.
//   Root cause: `ArtMethodMangler.replace()` copies `originalFlags` onto `replacementMethodId` with `kAccIntrinsic`
//     (whose upper 16 bits `0xffff0000` encode the intrinsic ordinal) and `kAccPreCompiled` intact, and leaves
//     `kAccIntrinsic` set on `hookedMethodId`. Android 16 ART ignores `kAccCompileDontBother` when those bits are set.
//   Upstream PR: In `ArtMethodMangler.replace()`, mask `replacementMethodId`'s `accessFlags` to `0xffff` when
//     `originalFlags & kAccIntrinsic` (else clear `kAccPreCompiled`) before adding `kAccNative | kAccCompileDontBother`,
//     and on `hookedMethodId` replace `kAccIntrinsic` + ordinal bits with `kAccPublicApi | kAccCompileDontBother`
//     (except signature-polymorphic native methods on `MethodHandle`/`VarHandle`); `revert()` already restores `originalMethod`.
export function methodAccessFlags(method: Java.Method): number {
  const api = getApi() as ArtHookApi | null;
  if (api?.flavor === "art") {
    const spec = getArtMethodSpec(Java.vm);
    const artMethod = resolveArtMethod(method);
    if (artMethod) {
      return withFaultedInMethod(method, spec.size, () => artMethod.add(spec.offset.accessFlags).readU32() & ACCESS_FLAGS_MASK);
    }
  }
  return 0;
}

export function repairAccessFlags(method: Java.Method, target: string): void {
  const mangler = manglerOf(method);
  const { hookedMethodId, replacementMethodId, originalMethod } = mangler ?? {};
  if (!hookedMethodId || !replacementMethodId || !originalMethod || originalMethod.accessFlags === undefined) return;
  recordMethodPointers(method, mangler);
  const originalFlags = originalMethod.accessFlags >>> 0;
  if ((originalFlags & kAccNative) !== 0 && SIGNATURE_POLYMORPHIC_CLASSES.has(method.holder.$className)) {
    logger.debug(`Kept the access flags of ${target}: signature polymorphic`);
    return;
  }
  const spec = getArtMethodSpec(Java.vm);
  const accessFlagsOffset = spec.offset.accessFlags;
  withFaultedInMethod(method, spec.size, () => {
    const replacementFlags = replacementMethodId.add(accessFlagsOffset);
    const flags = replacementFlags.readU32() >>> 0;
    if ((flags & kAccNative) === 0) {
      logger.debug(`Unexpected ArtMethod layout of the replacement of ${target}`);
      return;
    }
    const isIntrinsic = (originalFlags & kAccIntrinsic) !== 0;
    const runtimeFlags = isIntrinsic ? flags & ACCESS_FLAGS_MASK : flags & ~kAccPreCompiled;
    const repairedFlags = (runtimeFlags | kAccCompileDontBother) >>> 0;
    if (repairedFlags !== flags) {
      replacementFlags.writeU32(repairedFlags);
      logger.debug(`Access flags of the replacement of ${target}: 0x${flags.toString(16)} -> 0x${repairedFlags.toString(16)}`);
    }
    if (isIntrinsic) {
      const hookedFlags = ((originalFlags & ACCESS_FLAGS_MASK) | kAccPublicApi | kAccCompileDontBother) >>> 0;
      hookedMethodId.add(accessFlagsOffset).writeU32(hookedFlags);
      logger.debug(`Access flags of the intrinsic ${target}: 0x${originalFlags.toString(16)} -> 0x${hookedFlags.toString(16)}`);
    }
  });
}

// Whether the flags of an ArtMethod are where and what this needs: those of Java, and the one of an intrinsic.
export function hasKnownAccessFlags(): boolean {
  const api = getApi() as ArtHookApi | null;
  if (api?.flavor !== "art") return true;
  const { size, offset } = getArtMethodSpec(Java.vm);
  const flagsOf = (method: Java.Method): number =>
    withFaultedInMethod(method, size, () => resolveArtMethod(method)!.add(offset.accessFlags).readU32() & (kAccIntrinsic | ACCESS_FLAGS_MASK)) >>> 0;
  try {
    const [PUBLIC, PUBLIC_STATIC] = [0x1, 0x9];
    return (
      flagsOf(Java.use("java.lang.Integer").bitCount.overload("int")) === kAccIntrinsic + PUBLIC_STATIC &&
      flagsOf(Java.use("java.util.Optional").get.overload()) === PUBLIC
    );
  } catch (e) {
    logger.debug(`Couldn't check the access flags of ART: ${e}`);
    return false;
  }
}

// Issue 6 (frida-java-bridge `lib/android.js`: `fetchArtMethod()`, `patchArtMethod()`, `cloneArtMethodInLinearAlloc()`;
// frida-gum `gumexceptor-posix.c`: `GumExceptor`):
//   Symptom: On Android 15+ (API 35+, `api.isUserfaultfdGcActive === true`), installing or reverting a Java hook while
//     a background Concurrent Mark-Compact (`MarkCompact`) GC compacts memory intermittently throws
//     `Error: access violation accessing 0x...` inside `patchArtMethod()` / `fetchArtMethod()`.
//   Root cause: Under `UFFD_FEATURE_SIGBUS`, `MarkCompact::CompactionPause()` remaps `LinearAlloc` arenas via
//     `mremap(..., MREMAP_DONTUNMAP)` so the first touch raises `SIGBUS` (`BUS_ADRERR`) for ART's `libsigchain` handler
//     (`MarkCompact::SigbusHandler` -> `ConcurrentlyProcessLinearAllocPage`) to compact and map the page on demand.
//     Both non-boot `ArtMethod`s and `CreateCalleeSaveMethod` clones cached in `linearAllocClones` live in `LinearAlloc`.
//     Because `fetchArtMethod()`, `patchArtMethod()`, and `Memory.copy()` in `cloneArtMethodInLinearAlloc()` (as well as
//     our own `ArtMethod` reads/writes) use GumJS `NativePointer` / `Memory.copy`, `GumExceptor` (`gum_exceptor_try`,
//     installed above `libsigchain`) intercepts `SIGBUS` before `libsigchain` and throws a JS access-violation error.
//   Upstream PR: In `frida-java-bridge/lib/android.js`, perform `ArtMethod` reads, writes, and copies inside
//     `artController`'s `CModule` invoked via `NativeFunction` with `{ exceptions: "propagate" }` (or inside
//     `withRunnableArtThread`, which holds shared `mutator_lock_` so `CompactionPause` cannot remap mid-patch).
const canMoveMethods = (): boolean => (getApi() as ArtHookApi | null)?.isUserfaultfdGcActive === true;

function recordMethodPointers(method: Java.Method, mangler: ArtMethodMangler | undefined): void {
  const { hookedMethodId, replacementMethodId } = mangler ?? {};
  if (!hookedMethodId || hookedMethodId.isNull()) return;
  if (replacementMethodId && !replacementMethodId.isNull()) hookedByReplacement.set(addressOf(replacementMethodId), addressOf(hookedMethodId));
  const key = method.handle.toString();
  const previous = knownMethodPointers.get(key);
  knownMethodPointers.set(key, {
    hookedMethodId,
    replacementMethodId: replacementMethodId && !replacementMethodId.isNull() ? replacementMethodId : previous?.replacementMethodId,
  });
}

function faultInMethodPointers(method: Java.Method, size: number): void {
  if (size <= 0 || !canMoveMethods()) return;
  const known = knownMethodPointers.get(method.handle.toString());
  if (known) {
    readInNativeCode(known.hookedMethodId, size);
    if (known.replacementMethodId) readInNativeCode(known.replacementMethodId, size);
  } else {
    const artMethod = resolveArtMethod(method);
    if (artMethod) readInNativeCode(artMethod, size);
  }
}

function isAccessViolation(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("access violation accessing ");
}

// Retry if `CompactionPause` remaps `LinearAlloc` between `readInNativeCode()` and the JS read/write (`withRunnableArtThread`
// cannot wrap `method.implementation = ...` from outside because `cloneArtMethodInLinearAlloc()` enters it internally).
function withFaultedInMethod<T>(method: Java.Method, size: number, fn: () => T): T {
  for (let attempt = 0; ; attempt++) {
    faultInMethodPointers(method, size);
    try {
      return fn();
    } catch (e) {
      if (attempt + 1 >= UFFD_ART_METHOD_RETRIES || !canMoveMethods() || !isAccessViolation(e)) throw e;
    }
  }
}

// Issue 7 (frida-java-bridge `lib/class-factory.js`: `methodPrototype.implementation` setter;
// `lib/android.js`: `ArtMethodMangler.revert()`):
//   Symptom: If `method.implementation = fn` throws inside `mangler.replace()`, `method.implementation` remains non-null
//     pointing to a half-installed `NativeCallback`, and later setting `method.implementation = null` can throw
//     `TypeError` if `fetchArtMethod()` failed before setting `mangler.originalMethod`.
//   Root cause: `set implementation(fn)` assigns `this._r = replacement` before calling `mangler.replace(...)` without
//     rolling back on error, leaving `this._r` set outside `holder.$f._patchedMethods` and `artController.replacedMethods`;
//     `ArtMethodMangler.revert()` calls `patchArtMethod(hookedMethodId, this.originalMethod, vm)` -> `Object.keys(null)`.
//   Upstream PR: In `lib/class-factory.js`, assign `this._r` and `_patchedMethods.add(this)` only after `mangler.replace()`
//     succeeds (reverting any partial `hookedMethodId`/`interceptor` changes in `catch`), and null-check `this.originalMethod`
//     in `ArtMethodMangler.revert()`.
function cleanupFailedImplementation(method: Java.Method, size: number): void {
  const failedMangler = manglerOf(method);
  recordMethodPointers(method, failedMangler);
  if (method.implementation === null) return;
  if (failedMangler && !failedMangler.originalMethod) failedMangler.originalMethod = {};
  try {
    faultInMethodPointers(method, size);
    method.implementation = null;
  } catch (_) {}
}

let copyInJs: typeof Memory.copy | undefined;
let runningInstalls = 0;

// cloneArtMethodInLinearAlloc() copies the method in a NativeCallback, where an error can't be caught for another try: the hook
// would be installed with a copy of random bytes, and the next call would end the app. So ART has to handle the signal.
function withNativeArtMethodCopy<T>(size: number, fn: () => T): T {
  if (!canMoveMethods()) return fn();
  const memory = Memory as { copy: typeof Memory.copy };
  // Another thread can install a hook meanwhile.
  if (runningInstalls++ === 0) {
    const copy = (copyInJs = memory.copy);
    memory.copy = (destination, source, length) =>
      length === size ? copyInNativeCode(destination, source, size) : copy.call(Memory, destination, source, length);
  }
  try {
    return fn();
  } finally {
    if (--runningInstalls === 0) memory.copy = copyInJs!;
  }
}

function setMethodImplementation(method: Java.Method, implementation: Java.MethodImplementation, size: number): void {
  withFaultedInMethod(method, size, () => {
    try {
      withThreadsSuspendedForJumps(() => withNativeArtMethodCopy(size, () => (method.implementation = implementation)));
    } catch (e) {
      cleanupFailedImplementation(method, size);
      throw e;
    }
    recordMethodPointers(method, manglerOf(method));
  });
}

// Issue 8 (frida-java-bridge `lib/class-factory.js`: `invoke()` of a method):
//   Symptom: The app aborts with `global reference table overflow` if threads call a hooked method that returns an object without a
//     break, e.g. a `suspend` function of Kotlin. The memory of the script grows too. Without any hook, a loop of a script that
//     calls e.g. `Integer.valueOf()` more than 51,200 times has the same effect.
//   Root cause: The bridge creates a global reference for each returned object, and Frida deletes it later on its JS thread, also after
//     `$dispose()`. That thread gets too few turns while others run hooks, and ART only has room for 51,200 references.
//   Workaround: `originalOf()` moves the local reference to the frame of the hook, so the wrapper is valid as long as those of the
//     arguments: until the hooked call returns.
//   Upstream PR: Delete the reference at once in `$dispose()`, on the thread that calls it.
type ReturnType = { type: string; fromJni(reference: NativePointer, env: FramedEnv, owned: boolean): unknown };
type FramedEnv = JniEnv & { pushLocalFrame(capacity: number): number; popLocalFrame(result: NativePointer): NativePointer };
type InvokedMethod = { _p: unknown[]; invoke(receiver: Java.Wrapper, args: unknown[]): any };
const RETURN_TYPE = 4;

// Only for the code of a hook on the method.
export function originalOf(method: Java.Method): (receiver: Java.Wrapper, args: unknown[]) => any {
  const { _p: params } = method as unknown as InvokedMethod;
  const returnType = params[RETURN_TYPE] as ReturnType;
  if (returnType.type !== "pointer") return (receiver, args) => method.apply(receiver, args as Java.Wrapper[]);
  const borrowedType = {
    ...returnType,
    fromJni(reference: NativePointer, env: FramedEnv): unknown {
      const ofHook = env.popLocalFrame(reference);
      // The bridge removes one when the method has returned.
      env.pushLocalFrame(1);
      return returnType.fromJni(ofHook, env, false);
    },
  };
  const original: InvokedMethod = Object.create(method, { _p: { value: params.with(RETURN_TYPE, borrowedType) } });
  return (receiver, args) => original.invoke(receiver, args);
}

// Issue 9 (frida-java-bridge `lib/env.js`: `Env.prototype.stringFromJni()`, `Env.prototype.newStringUtf()`):
//   Symptom: A hook cuts each `String` that a method takes or returns at its first NUL character. With half a surrogate pair in
//     an argument, e.g. in a text that was cut inside an emoji, the method doesn't run, and the app gets null.
//   Root cause: The bridge converts each `String` to JavaScript and back. `readUtf16String()` and `Memory.allocUtf8String()` stop
//     at a NUL character, and `readUtf16String()` throws `invalid string` for half a pair.
//   Workaround: `readJavaString()` reads such a text by its UTF-16 code units, and `NewString()` creates it from them.
//   Upstream PR: Do the same in both functions, or pass on the reference of a `String` that the replacement doesn't change.
//     The NUL character is reported in https://github.com/frida/frida-java-bridge/issues/167.
Env.prototype.stringFromJni = function (this: JniEnv, string: NativePointer): string {
  return readJavaString(string, Infinity, this);
};

const newStringUtf: (this: JniEnv, text: string) => NativePointer = Env.prototype.newStringUtf;
Env.prototype.newStringUtf = function (this: JniEnv, text: string): NativePointer {
  const { handle } = this;
  const { newString, getStringLength, deleteLocalRef } = jniFunctions(this);
  if (text.isWellFormed()) {
    const string = newStringUtf.call(this, text);
    // It is shorter than a text with a NUL character. To search the text for one takes longer.
    if (string.isNull() || getStringLength(handle, string) === text.length) return string;
    deleteLocalRef(handle, string);
  }
  const units = new Uint16Array(text.length);
  for (let i = 0; i < text.length; i++) units[i] = text.charCodeAt(i);
  const characters = Memory.alloc(units.byteLength);
  characters.writeByteArray(units.buffer);
  return newString(handle, characters, text.length);
};

const STD_STRING_SIZE = 3 * Process.pointerSize;
const STD_STRING_DESTRUCTOR_SYMBOL = "_ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEED1Ev";

export function descriptorToClassName(descriptor: string): string {
  if (descriptor.startsWith("L") && descriptor.endsWith(";")) {
    return descriptor.slice(1, -1).replace(/\//g, ".");
  }
  if (descriptor.startsWith("[")) {
    return descriptor.replace(/\//g, ".");
  }
  return descriptor === "V" ? "void" : (PRIMITIVE_NAMES[descriptor] ?? descriptor);
}

let cachedGetDescriptor: NativeFunction<NativePointer, [NativePointer, NativePointer]> | null | undefined;

const stdStringDestructor = lazy(() => {
  const symbol =
    Process.findModuleByName("libart.so")?.findExportByName(STD_STRING_DESTRUCTOR_SYMBOL) ??
    Process.findModuleByName("libc++.so")?.findExportByName(STD_STRING_DESTRUCTOR_SYMBOL);
  return symbol && new NativeFunction(symbol, "void", ["pointer"]);
});

type ArtClassEnumApi = {
  flavor?: string;
  artClassLinker?: { address: NativePointer };
  "art::ClassLinker::VisitClasses"?: (classLinker: NativePointer, visitor: unknown) => void;
  "art::mirror::Class::GetDescriptor"?: NativePointer;
  $delete?: (ptr: NativePointer) => void;
};

export function withClassDescriptorReader<T>(
  api: Pick<ArtClassEnumApi, "art::mirror::Class::GetDescriptor" | "$delete">,
  fn: (readDescriptor: (klass: NativePointer) => string | null) => T,
): T | undefined {
  const getDescriptorAddr = api["art::mirror::Class::GetDescriptor"];
  if (!getDescriptorAddr) return undefined;
  cachedGetDescriptor ??= new NativeFunction(getDescriptorAddr, "pointer", ["pointer", "pointer"]);
  const getDescriptor = cachedGetDescriptor;
  // Zero-initialized 3-pointer buffer is a valid empty libc++ std::string, reused across visits.
  const storage = Memory.alloc(STD_STRING_SIZE);
  try {
    return fn((klass) => {
      const descPtr = getDescriptor(klass, storage);
      return descPtr.isNull() ? null : descPtr.readUtf8String();
    });
  } finally {
    const destructor = stdStringDestructor();
    if (destructor) {
      destructor(storage);
    } else if ((storage.readU8() & 1) !== 0 && api.$delete) {
      api.$delete(storage.add(2 * Process.pointerSize).readPointer());
    }
  }
}

const VISITOR_SLOTS = 8;

// For issues 10 and 11: a visitor of the bridge has its function in the third slot of its C++ vtable, and nothing in the first two. Another
// build of ART can call another slot, and a call of an empty one ends the app.
export function inEachSlot(visitor: NativePointer | { handle: NativePointer }): NativePointer | { handle: NativePointer } {
  // A function, before Android 7.
  if (visitor instanceof NativePointer) return visitor;
  const visit = visitor.handle
    .readPointer()
    .add(2 * Process.pointerSize)
    .readPointer();
  const handle = Memory.alloc((1 + VISITOR_SLOTS) * Process.pointerSize);
  handle.writePointer(handle.add(Process.pointerSize));
  for (let slot = 1; slot <= VISITOR_SLOTS; slot++) handle.add(slot * Process.pointerSize).writePointer(visit);
  // With the bridge's own, which keeps the function.
  return Object.assign(visitor, { handle });
}

// Issue 10 (frida-java-bridge `index.js`: `_enumerateLoadedClasses()`):
//   Symptom: `Java.enumerateLoadedClassesSync()` deadlocks on Android 15 when another thread runs `DefineClass()` or
//     `MarkCompact` GC requests `SuspendAll`.
//   Root cause: `_enumerateLoadedClasses()` calls `Class.getName()` via JNI inside `ClassLinker::VisitClasses()` while
//     holding `classloader_classes_lock_`. Allocating Java `String`s inside that lock can trigger GC / lock-order
//     inversion with `DefineClass()` and `SuspendAll`.
//   Upstream PR: Inside the ART `VisitClasses` callback in `lib/android.js`, read descriptors natively via
//     `art::mirror::Class::GetDescriptor(klass, &tempStdString)` without JNI calls or Java heap allocations, and convert
//     JNI descriptors to `Class.getName()` format in JS.
export function enumerateLoadedClassNames(): string[] {
  const api = getApi() as ArtClassEnumApi | null;
  const visitClasses = api?.["art::ClassLinker::VisitClasses"];
  const classLinker = api?.artClassLinker?.address;
  if (!api || api.flavor !== "art" || !visitClasses || !classLinker) {
    return Java.enumerateLoadedClassesSync();
  }
  const names = withClassDescriptorReader(api, (readDescriptor) => {
    const collected: string[] = [];
    Java.vm.perform(() => {
      withRunnableArtThread(Java.vm, Java.vm.getEnv(), () => {
        visitClasses(
          classLinker,
          inEachSlot(
            makeArtClassVisitor((klass) => {
              const desc = readDescriptor(klass);
              if (desc) collected.push(descriptorToClassName(desc));
              return true;
            }),
          ),
        );
      });
    });
    return collected;
  });
  return names ?? Java.enumerateLoadedClassesSync();
}

// Issue 11 (frida-java-bridge `index.js`: `_enumerateClassLoadersArt()`):
//   Symptom: `Java.enumerateClassLoaders()` ends the app with `SuspendAll timeout` if another thread suspends all threads at the
//     same time, e.g. for a garbage collection (seen on Android 15 and 16).
//   Root cause: The bridge calls `ThreadList::SuspendAll()` inside `withRunnableArtThread()`. A thread in this state counts as running
//     Java code until it checks for a suspension, which it doesn't do while it waits in `SuspendAll()`. So both threads wait for
//     each other, until ART gives up and aborts.
//   Workaround: call it in the native state, which the thread has in JavaScript. ART's own `ScopedSuspendAll` expects this too.
//     Like ART's JVMTI plugin, let no garbage collection run meanwhile: in the middle of one, `VisitClassLoaders()` would wait for
//     the collector, which waits for this thread.
//   Upstream PR: In `_enumerateClassLoadersArt()`, remove `withRunnableArtThread()`, take the thread from `getArtThreadFromEnv()`, and
//     create a `ScopedGCCriticalSection` before the call.
const ENTER_GC_CRITICAL_SECTION_SYMBOL = "_ZN3art2gc23ScopedGCCriticalSectionC1EPNS_6ThreadENS0_7GcCauseENS0_13CollectorTypeE";
const LEAVE_GC_CRITICAL_SECTION_SYMBOL = "_ZN3art2gc23ScopedGCCriticalSectionD1Ev";
const kGcCauseInstrumentation = 8;
// The one of Android 14 and later. ART only needs one that isn't 0, and that isn't a collector before.
const kCollectorTypeInstrumentation = 9;
const GC_CRITICAL_SECTION_SIZE = 64;

function withoutGc(thread: NativePointer, fn: () => void): void {
  const art = Process.findModuleByName("libart.so");
  const enter = art?.findExportByName(ENTER_GC_CRITICAL_SECTION_SYMBOL);
  const leave = art?.findExportByName(LEAVE_GC_CRITICAL_SECTION_SYMBOL);
  if (!enter || !leave) return fn();
  const section = Memory.alloc(GC_CRITICAL_SECTION_SIZE);
  new NativeFunction(enter, "void", ["pointer", "pointer", "int", "int"])(section, thread, kGcCauseInstrumentation, kCollectorTypeInstrumentation);
  try {
    fn();
  } finally {
    new NativeFunction(leave, "void", ["pointer"])(section);
  }
}

type ClassLoaderEnumerator = { _enumerateClassLoadersArt(callbacks: Java.EnumerateClassLoadersCallbacks): void };
type ArtClassLoadersApi = {
  vm: NativePointer;
  artClassLinker: { address: NativePointer };
  "art::ClassLinker::VisitClassLoaders"?: (classLinker: NativePointer, visitor: unknown) => void;
  "art::JavaVMExt::AddGlobalRef": (vm: NativePointer, thread: NativePointer, object: NativePointer) => NativePointer;
};

(Java as unknown as ClassLoaderEnumerator)._enumerateClassLoadersArt = ({ onMatch, onComplete }) => {
  const api = getApi() as unknown as ArtClassLoadersApi;
  const visitClassLoaders = api["art::ClassLinker::VisitClassLoaders"];
  if (!visitClassLoaders) throw new Error("This API is only available on Android >= 7.0");
  const loaderClass = Java.use("java.lang.ClassLoader");
  const env: JniEnv = Java.vm.getEnv();
  const thread = getArtThreadFromEnv(Java.vm.getEnv());
  const references: NativePointer[] = [];
  const visitor = inEachSlot(
    makeArtClassLoaderVisitor((loader) => {
      references.push(api["art::JavaVMExt::AddGlobalRef"](api.vm, thread, loader));
    }),
  );
  withoutGc(thread, () => withAllArtThreadsSuspended(() => visitClassLoaders(api.artClassLinker.address, visitor)));
  try {
    for (const reference of references) onMatch(Java.cast(reference, loaderClass));
  } finally {
    for (const reference of references) env.deleteGlobalRef(reference);
  }
  onComplete();
};

// Issue 12 (frida-java-bridge `lib/class-factory.js`: `makeMethodFromSpec()`):
//   Symptom: a hook on `StringBuilder.append()` or `toString()` calls itself until the stack overflows.
//   Root cause: The bridge creates the wrapper of a method when it is first used. It asks for its types with
//     `Method.getGenericReturnType()`, and Android's code for this uses a `StringBuilder`. If a hook of `StringBuilder` is the
//     first to use e.g. `Class.isInstance()`, creating this wrapper calls the hook again, which creates it again.
//   Workaround: `resolveClassMembers()` uses the methods that a hook needs once per class factory, before its first hook.
//   Upstream PR: Read the types with `getReturnType()` and `getParameterTypes()`, or create the wrapper of a method only once
//     per thread at a time.
const factoriesWithMembers = new WeakSet<Java.ClassFactory>();

// `$f` is the class factory of a class. It isn't in the public types, but the way over the class loader creates references.
export function resolveClassMembers({ $f: factory }: Java.Wrapper): void {
  if (factoriesWithMembers.has(factory)) return;
  factoriesWithMembers.add(factory);
  const stringClass = factory.use("java.lang.String").class;
  stringClass.isAssignableFrom(stringClass);
  stringClass.isInstance(null);
}

// Issue 13 (frida-java-bridge `lib/class-factory.js`: `Symbol.for('class')` of `Wrapper`):
//   Symptom: `.class` throws `ClassNotFoundException: java.lang.Class` when a custom class loader does not load boot classes,
//     and `.class.getInterfaces()`, `getDeclaredMethods()` and `getDeclaredFields()` throw `ClassNotFoundException: Didn't
//     find class "[Ljava/lang/Class;"` for a class of some class loaders, e.g. of a `PathClassLoader` without a parent.
//   Root cause: `.class` looks up `java.lang.Class` in the class factory of the class itself instead of the default class factory.
//   Workaround: `withClassHandle()` borrows the raw `jclass` handle directly, and `classObjectOf()` casts it to the
//     `java.lang.Class` of the default class factory.
//   Upstream PR: Always use the `java.lang.Class` of the default class factory.
//     https://github.com/frida/frida-java-bridge/pull/431 finds the array types in such class loaders, but not `java.lang.Class`.
type ClassHandleBorrower = { $borrowClassHandle(env: Java.Env): { value: NativePointer; unref(env: Java.Env): void } };

export function withClassHandle<T>(javaClass: Java.Wrapper, fn: (classHandle: NativePointer) => T): T {
  const env = Java.vm.getEnv();
  const borrowed = (javaClass as unknown as ClassHandleBorrower).$borrowClassHandle(env);
  try {
    return fn(borrowed.value);
  } finally {
    borrowed.unref(env);
  }
}

export const classObjectOf = (javaClass: Java.Wrapper): Java.Wrapper =>
  withClassHandle(javaClass, (handle) => Java.cast(handle, Java.use("java.lang.Class")));

const kGcCauseBackground = 2;
const WAIT_FOR_GC_TO_COMPLETE_SYMBOL = "_ZN3art2gc4Heap19WaitForGcToCompleteENS0_7GcCauseEPNS_6ThreadE";
const UNUSED_METHOD = { className: "java.lang.Compiler", name: "disable" };

let gcInstrumentationAwaited = false;

// Issue 14 (frida-java-bridge `lib/android.js`: `ensureArtKnowsHowToHandleMethodInstrumentation()`):
//   Symptom: Installing the process's very first Java hook while a copying GC cycle is in progress crashes the app on
//     the first call to the hooked method.
//   Root cause: `instrumentArtGarbageCollection()` attaches its `ConcurrentCopying::CopyingPhase` listener lazily during
//     the first `ArtMethodMangler.replace()` call (`notifyArtMethodHooked()`), after `cloneArtMethod()` already copied
//     the `ArtMethod`'s 32-bit `declaring_class_` GcRoot. An already-running copying GC moves the `Class` object without
//     firing the listener or updating `replacementMethodId`'s `declaring_class_`.
//   Upstream PR: In `ensureArtKnowsHowToHandleMethodInstrumentation()`, after `instrumentArtGarbageCollection()`, call
//     `art::gc::Heap::WaitForGcToComplete(artHeap, kGcCauseBackground, self)` before `cloneArtMethod()` runs (or attach
//     GC instrumentation before cloning the first `ArtMethod`).
export function awaitGcInstrumentation(): void {
  if (gcInstrumentationAwaited) return;
  gcInstrumentationAwaited = true;
  try {
    const method: Java.Method = Java.use(UNUSED_METHOD.className)[UNUSED_METHOD.name].overload();
    withInterpreterFunctions(() => installJavaHook(method, function () {}));
    revertJavaHook(method);
    waitForRunningGc();
  } catch (e) {
    logger.debug(`Couldn't wait for a running GC before the first hook: ${e}`);
  }
}

export function waitForRunningGc(): boolean {
  const api = getApi();
  const waitForGcToComplete = Process.findModuleByName("libart.so")?.findExportByName(WAIT_FOR_GC_TO_COMPLETE_SYMBOL);
  if (api === null || !api.artHeap || !waitForGcToComplete) return false;
  // Default NativeFunction scheduling lets other threads run JS (e.g., native hooks on the GC thread) while waiting.
  const wait = new NativeFunction(waitForGcToComplete, "int", ["pointer", "int", "pointer"]);
  Java.vm.perform(() => wait(api.artHeap, kGcCauseBackground, getArtThreadFromEnv(Java.vm.getEnv())));
  return true;
}

// Issue 15 (frida-java-bridge `lib/android.js`: `ArtQuickCodeInterceptor`, `InlineHook`):
//   Symptom: The app can crash with `SIGBUS` or `SIGSEGV` when a hook is removed or the script is unloaded while other threads
//     call Java code, seldom also when a hook is installed. On arm64, they often jump to the address `0x6d0317e46d020fe2`.
//   Root cause: The bridge replaces the first 16 bytes of ART's entry points, and of a hooked method that is compiled, by a jump
//     that reads its target from the bytes behind it. `deactivate()` writes the original code back while threads run through it.
//     Until the processor no longer has the jump in its cache, it takes the original code as the target. And a thread that the
//     system paused in the middle of these bytes goes on with half of the old and half of the new code.
//   Workaround: write them while ART suspends all threads that run Java code, which it never does in these bytes. Like in
//     issue 11, this thread is in the native state.
//   Upstream PR: Call `Memory.patchCode()` in `withAllArtThreadsSuspended()` in `writeArtQuickCodePrologue*()`, `deactivate()` and
//     `InlineHook.revert()`.
const SUSPEND_ALL_SYMBOL = "_ZN3art10ThreadList10SuspendAllEPKcb";
const RESUME_ALL_SYMBOL = "_ZN3art10ThreadList9ResumeAllEv";
const canSuspendThreads = lazy(() => {
  const art = Process.findModuleByName("libart.so");
  return [SUSPEND_ALL_SYMBOL, RESUME_ALL_SYMBOL].every((symbol) => art?.findExportByName(symbol));
});

// Of the code that the jumps lead to. No thread runs it before the jump is there.
const SMALLEST_TRAMPOLINE = 128;

const globals = globalThis as { Memory: typeof Memory };
const fridaMemory = Memory;
const memoryForJumps = Object.create(fridaMemory, {
  patchCode: {
    value(address: NativePointerValue, size: number | UInt64, apply: MemoryPatchApplyCallback) {
      const patch = () => fridaMemory.patchCode(address, size, apply);
      if (Number(size) < SMALLEST_TRAMPOLINE && canSuspendThreads()) withAllArtThreadsSuspended(patch);
      else patch();
    },
  },
}) as typeof Memory;
let runningPatches = 0;

function withThreadsSuspendedForJumps<T>(fn: () => T): T {
  // Another thread can install a hook meanwhile.
  if (runningPatches++ === 0) globals.Memory = memoryForJumps;
  try {
    return fn();
  } finally {
    if (--runningPatches === 0) globals.Memory = fridaMemory;
  }
}

// When the script is unloaded, the bridge removes what is left: the jumps of ART's entry points and the hooks of user scripts.
const disposableFactory = Java.ClassFactory.prototype as unknown as { _dispose: (this: unknown, env: Java.Env) => void };
const disposeFactory = disposableFactory._dispose;
disposableFactory._dispose = function (env) {
  withThreadsSuspendedForJumps(() => disposeFactory.call(this, env));
};

// Issue 16 (frida-java-bridge `lib/android.js`: `ensureClassInitialized()`):
//   Symptom: On API 36.1, `Java.use()` of an array class, e.g. `[Ljava.lang.String;`, ends the app with `SIGSEGV` in
//     `art::mirror::Class::FindInstanceField()` below `GetFieldID()`. So does reading a field whose type is such an array.
//   Root cause: The bridge asks for the field `x` of each class, as ART initializes a class in `GetFieldID()`, see issue 28. An array
//     class has no fields, and this version of ART reads the list of them without checking that there is one.
//   Workaround: leave this call out for an array class, which has no static initializer.
//   Upstream PR: Do the same in `ensureClassInitialized()`. Reported in https://github.com/frida/frida-java-bridge/issues/422,
//     proposed in https://github.com/frida/frida-java-bridge/pull/433.
const getFieldId: (this: Java.Env, classRef: NativePointer, name: string, signature: string) => NativePointer = Env.prototype.getFieldId;
Env.prototype.getFieldId = function (this: Java.Env, classRef: NativePointer, name: string, signature: string): NativePointer {
  if (name === "x" && signature === "Z" && this.getClassName(classRef).startsWith("[")) return NULL;
  return getFieldId.call(this, classRef, name, signature);
};

// Issue 17 (frida-java-bridge `lib/android.js`: `tryGetEnvJvmti()`):
//   Symptom: On arm64, the first `Java.use()` throws `Error: access violation accessing 0x0`, and a later one crashes the
//     app with `SIGSEGV` in `art::FindOatMethodFor()` below `JNI::FindClass()` (seen on Android 16 in an app that starts).
//   Root cause: On arm64, ART suspends a thread by making compiled Java code read address 0 (`ldr x21, [x21]`), and its
//     signal handler expects that `SIGSEGV`. `tryGetEnvJvmti()` calls `Runtime::EnsurePluginLoaded()`, which runs Java
//     code, through a `NativeFunction` without `exceptions: "propagate"`. Frida steals the signal and unwinds the call, so
//     the thread's `ManagedStack` keeps pointing to frames that are gone. x86_64 polls without a signal.
//   Workaround: create the functions of that call with `exceptions: "propagate"`. Its result is cached by the bridge.
//   Upstream PR: Pass `nativeFunctionOptions` to the `ensurePluginLoaded` `NativeFunction` in `tryGetEnvJvmti()`.
//     Proposed in https://github.com/frida/frida-java-bridge/pull/427.
export function loadJvmti(api: { jvmti?: unknown } | null = getApi() as { jvmti?: unknown } | null): void {
  const scope = globalThis as unknown as { NativeFunction: NativeFunctionConstructor };
  const original = scope.NativeFunction;
  scope.NativeFunction = new Proxy(original, {
    construct: (target, args) => Reflect.construct(target, args.length === 3 ? [...args, { exceptions: "propagate" }] : args),
  });
  try {
    void api?.jvmti;
  } finally {
    scope.NativeFunction = original;
  }
}

// Before any Java.use(), also one of a user script.
if (Java.available) loadJvmti();

type SharedQuickCodeEntry = { interceptor: ArtQuickCodeInterceptor; refCount: number };
const sharedQuickCodeInterceptors = new Map<string, SharedQuickCodeEntry>();
const sharedQuickCodeKeys = new WeakMap<ArtMethodMangler, string>();

// Issue 18 (frida-java-bridge `lib/android.js`: `ArtMethodMangler.replace()` / `revert()`, frida/frida-java-bridge#426):
//   Symptom: Hooking two methods that share the same AOT `quickCode` entrypoint (e.g. deduplicated `art_jni_trampoline`
//     stubs on `StrictMath`) and reverting them in FIFO order corrupts the prologue or unhooks the still-active method.
//   Root cause: `ArtMethodMangler.replace()` instantiates a new `ArtQuickCodeInterceptor` whenever `!isArtQuickEntrypoint(quickCode)`,
//     double-patching `quickCodeAddress` so the second interceptor's `overwrittenPrologue` records the first interceptor's
//     jump bytes instead of the original instructions; `revert()` unconditionally restores `overwrittenPrologue`.
//   Upstream PR: Reference-count `ArtQuickCodeInterceptor` instances in a module-level `Map<string, { interceptor, count }>`
//     keyed by `quickCodeAddress` inside `lib/android.js`, calling `activate()` on `0 -> 1` and `deactivate()` on `1 -> 0`.
//     Proposed in https://github.com/frida/frida-java-bridge/pull/428.
export function installJavaHook(method: Java.Method, implementation: Java.MethodImplementation): void {
  if (method.implementation !== null) revertJavaHook(method);

  const api = getApi() as (ArtHookApi & Record<string, unknown>) | null;
  if (!api || api.flavor !== "art") {
    method.implementation = implementation;
    return;
  }
  const spec = getArtMethodSpec(Java.vm);
  const quickCodeOffset = spec.offset.quickCode;
  const artMethod = resolveArtMethod(method);
  if (quickCodeOffset === undefined || !artMethod) {
    setMethodImplementation(method, implementation, spec.size);
    return;
  }

  const quickCodeSlot = artMethod.add(quickCodeOffset);
  const readQuickCode = () => withFaultedInMethod(method, spec.size, () => quickCodeSlot.readPointer());
  let realQuickCode = readQuickCode();
  if ([api.artQuickResolutionTrampoline, api.artClassLinker?.quickResolutionTrampoline].some((stub) => stub?.equals(realQuickCode))) {
    publishInitializedClasses();
    realQuickCode = readQuickCode();
  }
  const flags = withFaultedInMethod(method, spec.size, () => artMethod.add(spec.offset.accessFlags).readU32() >>> 0);
  const key = realQuickCode.toString();
  const existing = sharedQuickCodeInterceptors.get(key);

  if (existing) {
    const tempEntrypoint =
      (flags & kAccNative) !== 0 ? api.artClassLinker?.quickGenericJniTrampoline : api.artClassLinker?.quickToInterpreterBridgeTrampoline;
    if (tempEntrypoint && !tempEntrypoint.isNull()) {
      withFaultedInMethod(method, spec.size, () => quickCodeSlot.writePointer(tempEntrypoint));
      try {
        setMethodImplementation(method, implementation, spec.size);
      } catch (e) {
        withFaultedInMethod(method, spec.size, () => quickCodeSlot.writePointer(realQuickCode));
        throw e;
      }
      const mangler = manglerOf(method);
      if (mangler?.originalMethod) mangler.originalMethod.quickCode = realQuickCode;
      withFaultedInMethod(method, spec.size, () => quickCodeSlot.writePointer(realQuickCode));
      if (mangler) {
        existing.refCount++;
        sharedQuickCodeKeys.set(mangler, key);
      }
      return;
    }
  }

  setMethodImplementation(method, implementation, spec.size);
  const jump = jumpInsteadOf(realQuickCode, api);
  if (jump) withFaultedInMethod(method, spec.size, () => quickCodeSlot.writePointer(jump));
  const mangler = manglerOf(method);
  const interceptor = mangler?.interceptor;
  if (mangler && interceptor) {
    const interceptorKey = interceptor.quickCodeAddress.toString();
    const tracked = sharedQuickCodeInterceptors.get(interceptorKey);
    if (tracked) {
      tracked.refCount++;
    } else {
      sharedQuickCodeInterceptors.set(interceptorKey, { interceptor, refCount: 1 });
    }
    sharedQuickCodeKeys.set(mangler, interceptorKey);
  }
}

// What ART calls for a hooked method: the `NativeCallback` of the bridge, unless setNativeEntry() has replaced it.
export function nativeEntryOf(method: Java.Method): NativePointer | undefined {
  const slot = nativeEntrySlot(method);
  return slot && withFaultedInMethod(method, getArtMethodSpec(Java.vm).size, () => slot.readPointer());
}

export function setNativeEntry(method: Java.Method, entry: NativePointer): void {
  const slot = nativeEntrySlot(method);
  if (slot) withFaultedInMethod(method, getArtMethodSpec(Java.vm).size, () => slot.writePointer(entry));
}

function nativeEntrySlot(method: Java.Method): NativePointer | undefined {
  const { jniCode } = getArtMethodSpec(Java.vm).offset;
  const replacement = manglerOf(method)?.replacementMethodId;
  return jniCode === undefined || !replacement ? undefined : replacement.add(jniCode);
}

export function revertJavaHook(method: Java.Method): void {
  const mangler = manglerOf(method);
  recordMethodPointers(method, mangler);
  const key = mangler ? sharedQuickCodeKeys.get(mangler) : undefined;
  if (mangler && key !== undefined) {
    sharedQuickCodeKeys.delete(mangler);
    const entry = sharedQuickCodeInterceptors.get(key);
    if (entry) {
      entry.refCount--;
      if (entry.refCount > 0) {
        mangler.interceptor = null;
      } else {
        sharedQuickCodeInterceptors.delete(key);
        mangler.interceptor = entry.interceptor;
      }
    }
  }
  const api = getApi() as ArtHookApi | null;
  const size = api?.flavor === "art" ? getArtMethodSpec(Java.vm).size : 0;
  withFaultedInMethod(method, size, () =>
    withThreadsSuspendedForJumps(() => {
      method.implementation = null;
    }),
  );
}

// Issue 19 (frida-java-bridge `lib/class-factory.js`: `methodPrototype.implementation` setter):
//   Symptom: The app crashes some time after `method.implementation = null` if another thread was in the method, e.g. in
//     `StringBuilder.append()`, or if the text of a stack trace with the method is read later.
//   Root cause: The setter sets `this._r = undefined`, the only reference to the replacement with its `NativeCallback` and the
//     cloned `ArtMethod`. The next garbage collection of JavaScript frees both, while a thread that ART sent to the
//     replacement earlier can still be in it, wait for the JS lock, or return through it.
//   Workaround: `RetiredReplacements` keeps each replacement until no call has been in it for a while, which `countCalls()` counts.
//   Upstream PR: Keep reverted replacements in the class factory, count the calls in flight in the `NativeCallback`, and free
//     a replacement once there are none. https://github.com/frida/frida-java-bridge/pull/415 does it for a script that is unloaded,
//     but not for `method.implementation = null`.
export function countCalls(calls: CallCounts, implementation: Java.MethodImplementation): Java.MethodImplementation {
  return function (this: Java.Wrapper, ...args: any[]) {
    calls.inFlight++;
    try {
      return implementation.apply(this, args);
    } finally {
      calls.inFlight--;
      calls.finished++;
    }
  };
}

type RetiredReplacement = { replacement?: unknown; release?: () => void; lastStack: number };

function releaseSafely({ replacement, release }: RetiredReplacement): void {
  try {
    if (replacement) forgetMethods();
    release?.();
  } catch (e) {
    logger.warn(`Failed to release what an unhooked Java method used: ${e}`);
  }
}

// Keeps reverted replacements alive until no thread can still be inside them.
export class RetiredReplacements extends RetiredCalls<RetiredReplacement> {
  constructor(idleMs?: number) {
    super(idleMs, ({ lastStack }) => areStacksRead(lastStack), releaseSafely);
  }

  revert(method: Java.Method, calls: CallCounts): void {
    const replacement = method.implementation;
    revertJavaHook(method);
    this.add(calls, { replacement, lastStack: currentStackNumber() });
  }

  releaseWhenIdle(calls: CallCounts, release: () => void): void {
    this.add(calls, { release, lastStack: currentStackNumber() });
  }
}

const MAKE_VISIBLY_INITIALIZED_SYMBOL = "_ZN3art11ClassLinker40MakeInitializedClassesVisiblyInitializedEPNS_6ThreadEb";

const makeVisiblyInitialized = lazy(() => {
  const symbol = Process.findModuleByName("libart.so")?.findExportByName(MAKE_VISIBLY_INITIALIZED_SYMBOL);
  return symbol && new NativeFunction(symbol, "void", ["pointer", "pointer", "uint8"]);
});

// Issue 20 (frida-java-bridge `lib/android.js`: `instrumentArtFixupStaticTrampolines()`):
//   Symptom: On arm64, a hook on a static method never fires, or no longer after a while, if it was installed soon after
//     its class was initialized (seen on Android 15).
//   Root cause: ART publishes an initialized class to all threads later, for many classes at once. Until then, a static
//     method has the resolution trampoline as `quickCode`, which `MarkVisiblyInitialized()` then overwrites, and the hook
//     with it. The bridge repairs that from the middle of this function, but finds the place by a pattern of machine code
//     that not every build of ART has. x86_64 publishes a class right away.
//   Upstream PR: In `ArtMethodMangler.replace()`, if `quickCode` is the resolution trampoline, call
//     `ClassLinker::MakeInitializedClassesVisiblyInitialized(self, true)` first and read `quickCode` again.
//     https://github.com/frida/frida-java-bridge/pull/388 hooks the callback that publishes the classes instead, but only on
//     Android 16 and later. https://github.com/frida/frida-java-bridge/pull/432 has such lost calls of a plain script
//     on Android 17, and installs the hooks again when ART has verified a class.
export function publishInitializedClasses(): void {
  const { artClassLinker } = getApi() as { artClassLinker: { address: NativePointer } };
  const publish = makeVisiblyInitialized();
  if (publish) Java.vm.perform(() => publish(artClassLinker.address, getArtThreadFromEnv(Java.vm.getEnv()), 1));
}

// Issue 21, only relevant for frooky (frida-java-bridge `lib/android.js`: `ArtMethodMangler.replace()`):
//   Symptom: On Android 12+, the hook on a method of a class that ART hasn't verified yet never fires once the app uses the class,
//     unless a garbage collection comes first. ART verifies a class at the latest when it initializes it, so
//     a class of `Java.use()` is verified, but not one of `useUninitialized()` (issue 28).
//   Root cause: Until then, the entry point of a method without compiled code is ART's interpreter bridge, which the hook relies on.
//     `UpdateClassAfterVerification()` replaces it with the one of nterp, but only if it is exactly the interpreter bridge.
//   Workaround: `jumpInsteadOf()` gives a jump to the interpreter bridge as entry point.
//   Upstream PR: Use such a jump in `ArtMethodMangler.replace()` if the entry point is the interpreter bridge.
//     https://github.com/frida/frida-java-bridge/pull/432 installs the hooks again after `ClassLinker::VerifyClass()` instead.
let interpreterBridgeJump: { page: NativePointer; entry: NativePointer } | undefined;

function jumpInsteadOf(quickCode: NativePointer, api: ArtHookApi): NativePointer | undefined {
  const bridge = api.artQuickToInterpreterBridge;
  if (!bridge || !api.artNterpEntryPoint) return undefined;
  if (![bridge, api.artClassLinker?.quickToInterpreterBridgeTrampoline].some((entry) => entry?.equals(quickCode))) return undefined;
  if (!interpreterBridgeJump) {
    const page = Memory.alloc(Process.pageSize);
    // ART can read the header in front of an entry point. That of an empty method is zero.
    const entry = page.add(64);
    Memory.patchCode(entry, 32, (code) => {
      if (Process.arch === "arm64") {
        const writer = new Arm64Writer(code, { pc: entry });
        writer.putLdrRegAddress("x16", bridge);
        writer.putBrReg("x16");
        writer.flush();
      } else {
        const writer = new X86Writer(code, { pc: entry });
        writer.putJmpAddress(bridge);
        writer.flush();
      }
    });
    interpreterBridgeJump = { page, entry };
  }
  return interpreterBridgeJump.entry;
}

// Issue 22, no bug (frida-java-bridge `lib/class-factory.js`: `Symbol.for('find')` of `Wrapper`):
//   Need: hook a method by the class that a hook file names, also if only a superclass declares this overload, e.g.
//     `BufferedInputStream.read(byte[])`, which `FilterInputStream` declares.
//   Today: a member is looked up by its name in the model of the class, then in that of the superclass, and so on. The search
//     ends at the first class that declares the name, with the overloads of this class only. The others are in `$super`.
//   Workaround: `superclassesOf()` gives the superclasses, the nearest first, each of which has its own overloads.
//   Upstream PR: Add the overloads of the superclasses whose parameters differ to the dispatcher.
export const superclassesOf = cachedByObject((javaClass: Java.Wrapper): readonly Java.Wrapper[] => findSuperclasses(classObjectOf(javaClass)));

function findSuperclasses(classObject: Java.Wrapper): Java.Wrapper[] {
  const superclass: Java.Wrapper | null = classObject.getSuperclass();
  if (superclass === null) return [];
  let wrapper: Java.Wrapper;
  try {
    wrapper = useUninitialized(classFactoryOf(superclass.getClassLoader()), superclass.getName());
  } catch (_) {
    return findSuperclasses(superclass);
  }
  return [wrapper, ...superclassesOf(wrapper)];
}

// Issue 23, no bug (frida-java-bridge `lib/class-model.js`: `Model`; `lib/class-factory.js`: `$l` of `Wrapper`, `_p` of `Field`):
//   Need: the names and JNI ids of the fields and methods that a class declares, to read them with one JNI call each. Android
//     hides private fields of its classes from reflection and `GetFieldID()`, but not from the bridge.
//   Today: the public `$ownMembers` has the names, but not which are methods, nor the ids. The model of a class has both, but
//     is private: `f:i<id>` for a field and `m:i<id>:s<id>` for the overloads of a method, with `s` for static.
//   Workaround: `declaredMembersOf()` and `fieldIdOf()` read the private properties.
//   Upstream PR: Add a public way to list the members of a class with their kinds and ids.
export type DeclaredMember = { name: string; isMethod: boolean; instanceIds: NativePointer[] };

// Without the constructors.
export function declaredMembersOf({ $l: model }: Java.Wrapper): DeclaredMember[] {
  const names = (model.list() as string[]).filter((name) => !name.startsWith("<"));
  return names.map((name) => {
    const [kind, ...ids] = (model.find(name) as string).split(":");
    return { name, isMethod: kind === "m", instanceIds: ids.filter((id) => id[0] === "i").map((id) => ptr(id.slice(1))) };
  });
}

export const fieldIdOf = (className: string, name: string): NativePointer => Java.use(className)[name]._p[3];

// Issue 24, no bug (frida-java-bridge `lib/class-factory.js`: `ClassFactory.cast()`, `ClassFactory._getType()`):
//   Need: a wrapper of an object that is only used during a hooked call.
//   Today: `Java.cast()` creates a global reference, so that the wrapper stays valid. Frida deletes it later on its JS thread,
//     and the app's threads wait for that: ~30 us per call on ARM64 emulators. `cast()` of a class factory has a parameter
//     `owned` to leave it out, but it isn't in the public types, and there is no public function for an array.
//   Workaround: `borrowAs()` and `wrapPrimitiveArray()` use both. Their wrappers are only valid as long as the reference.
//   Gain, for a wrapper with one call of a method, on a thread of the app: 48.3 us -> 19.1 us, 2.5x (21.8 us -> 9.2 us, 2.4x).
//     With `Java.cast()` and `$dispose()`: 39.4 us (23.0 us).
//   Upstream PR: Add an option to `Java.cast()` to borrow the reference, also for the types of arrays.
type CastWithOwnership = { cast(object: Java.Wrapper | NativePointer, javaClass: Java.Wrapper, owned: boolean): Java.Wrapper };

export function borrowAs(object: Java.Wrapper | NativePointer, javaClass: Java.Wrapper): Java.Wrapper {
  return (Java.classFactory as unknown as CastWithOwnership).cast(object, javaClass, false);
}

type ArrayType = { fromJni(handle: NativePointer, env: Java.Env, owned: boolean): Java.Wrapper };

export function wrapPrimitiveArray(reference: NativePointer, type: string): Java.Wrapper {
  const classFactory = Java.classFactory as unknown as { _getType(typeName: string): ArrayType };
  return classFactory._getType(type).fromJni(reference, Java.vm.getEnv(), false);
}

// Issue 25, no bug (frida-java-bridge `lib/android.js`: `withRunnableArtThread()`):
//   Need: read the memory of a Java object without letting ART's MarkCompact GC unmap the heap underneath the thread.
//     Between `mremap(..., MREMAP_DONTUNMAP)` and `UFFDIO_REGISTER` in `MarkCompact::CompactionPause()`, `kRunnable`
//     threads are suspended, and a read from `kNative` faults a zero page into `dalvik-main space`.
//   Today: `withRunnableArtThread()` holds ART's shared `mutator_lock_` while `fn` runs, but is only in `lib/android.js`.
//   Workaround: `inRunnableThread()` wraps `withRunnableArtThread()`.
export function inRunnableThread<T>(fn: () => T): T {
  let result!: T;
  withRunnableArtThread(Java.vm, Java.vm.getEnv(), () => {
    result = fn();
  });
  return result;
}

// Issue 26, no bug (frida-java-bridge `lib/types.js`: `fromJni()` of `getArrayType()`):
//   Need: the elements that an array of objects has after the hooked call, e.g. the array that `List.toArray(T[])` fills.
//   Today: a hook gets this array as a JavaScript array with a copy of the elements from before the call. The array itself is
//     only in the private `$w`.
//   Workaround: `arrayReference()` reads `$w`. The reference is only valid as long as the one that the bridge got, i.e. until
//     the hooked call returns.
//   Upstream PR: Add a public property with the wrapper of the array.
export const arrayReference = (value: unknown): NativePointer | undefined =>
  Array.isArray(value) ? (value as { $w?: Java.Wrapper }).$w?.$h : undefined;

// Issue 27, no bug (frida-java-bridge `lib/android.js`: `instrumentArtMethodInvocationFromInterpreter()`):
//   Need: install the first hook of an app in less time, as a thread of the app that calls a hooked function waits for it.
//   Today: to find `DoCall()` of ART's interpreter, the bridge lists all exports and symbols of libart.so, about 15,000, and
//     compares each name with a regular expression.
//   Workaround: `withInterpreterFunctions()` looks the functions up by their names, and lets the bridge list only these. If ART
//     has none of them, the bridge lists all.
//   Gain, for one hook in a new app: 105 ms -> 63 ms, 1.7x (44 ms -> 17 ms, 2.6x).
//   Upstream PR: Look them up with `findExportByName()` and `findSymbolByName()`.
const doCall = (flags: string, parameters: string): string =>
  `_ZN3art11interpreter6DoCallILb${flags}EEEbPNS_9ArtMethodEPNS_6ThreadERNS_11ShadowFrameEPKNS_11InstructionE${parameters}PNS_6JValueE`;
const DO_CALL_SYMBOLS = [
  // Android 14 and later.
  ...["0", "1"].map((flag) => doCall(flag, "tb")),
  ...["0ELb0", "0ELb1", "1ELb0", "1ELb1"].map((flags) => doCall(flags, "t")),
];

export function interpreterFunctions(art: Module): { name: string; address: NativePointer }[] {
  return DO_CALL_SYMBOLS.flatMap((name) => {
    const address = art.findExportByName(name) ?? art.findSymbolByName(name);
    return address ? [{ name, address }] : [];
  });
}

export function withInterpreterFunctions(installFirstHook: () => void): void {
  const art = (getApi() as { module?: Module } | null)?.module;
  const functions = art ? interpreterFunctions(art) : [];
  if (!art || functions.length === 0) return installFirstHook();
  Object.defineProperties(art, {
    enumerateExports: { value: () => [], configurable: true },
    enumerateSymbols: { value: () => functions, configurable: true },
  });
  try {
    installFirstHook();
  } finally {
    // The module has those of its prototype again.
    delete (art as Partial<Module>).enumerateExports;
    delete (art as Partial<Module>).enumerateSymbols;
  }
}

// Issue 28, no bug (frida-java-bridge `lib/android.js`: `ensureClassInitialized()`):
//   Need: look at and hook the methods of a class that the hook file doesn't name, e.g. of an implementation of an interface,
//     without running its static initializer earlier than the app does. For an activity of an app that doesn't run yet, this can
//     fail, e.g. as there is no `Application`, and the app then can't use the class any more.
//   Today: `ClassFactory.use()` initializes each class on purpose, as a script expects that it can read a static field or hook a
//     static method then. It asks for a field `x`, as ART initializes a class in `GetFieldID()`.
//   Workaround: `useUninitialized()` leaves this call out. Its wrappers aren't those of `use()`, as others expect that a class is
//     initialized. Hooks on such a class need the workaround of issue 21.
//   Upstream PR: https://github.com/frida/frida-java-bridge/pull/424 adds hooks on static initializers, and initializes a class only
//     when a static member of it is used or hooked.
const leftUninitialized = new Map<number, string>();
const getFieldIdUnlessOfArray: typeof getFieldId = Env.prototype.getFieldId;
Env.prototype.getFieldId = function (this: Java.Env, classRef: NativePointer, name: string, signature: string): NativePointer {
  if (name === "x" && signature === "Z") {
    const className = leftUninitialized.get(Process.getCurrentThreadId());
    if (className !== undefined && className === this.getClassName(classRef)) return NULL;
  }
  return getFieldIdUnlessOfArray.call(this, classRef, name, signature);
};

type ClassUser = { use(className: string, options: { cache: "skip" }): Java.Wrapper; _classes: Record<string, Java.Wrapper | symbol | undefined> };
const uninitializedClassesOf = cachedByObject((_factory: Java.ClassFactory) => new Map<string, Java.Wrapper>());

export function useUninitialized(factory: Java.ClassFactory, className: string): Java.Wrapper {
  const user = factory as unknown as ClassUser;
  // Its methods can be hooked by a script of the user. It is a symbol while another thread creates it.
  const used = user._classes[className];
  if (used !== undefined && typeof used !== "symbol") return used;
  const classes = uninitializedClassesOf(factory);
  let javaClass = classes.get(className);
  if (!javaClass) {
    const tid = Process.getCurrentThreadId();
    // Loading the class can run code of the app, and with it a hook.
    const outer = leftUninitialized.get(tid);
    leftUninitialized.set(tid, className);
    try {
      javaClass = user.use(className, { cache: "skip" });
    } finally {
      if (outer === undefined) leftUninitialized.delete(tid);
      else leftUninitialized.set(tid, outer);
    }
    classes.set(className, javaClass);
  }
  return javaClass;
}

// Issue 29, no bug (frida-java-bridge `lib/android.js`: `getArtThreadSpec()`, `getArtThreadFromEnv()`):
//   Need: know in a hook of a native function whether ART can walk the Java stack. A walk starts at the frame of the native method that
//     Java has called. A `@CriticalNative` method has none, e.g. `System.nanoTime()`, and neither does ART itself when it calls a
//     function: then the walk reads what is left of older calls, and crashes the app.
//   Today: the bridge knows where a thread of ART keeps its last frame, but has no public function for it.
//   Workaround: `hasFrameOfNativeMethod()` reads it with the offsets of the bridge. It isn't needed in the state that a native method
//     puts its thread into, which `rememberNativeThreadState()` reads on a thread that runs native code. Only a `@FastNative` method
//     doesn't change the state, but has a frame.
//   Upstream PR: Export `getArtThreadSpec()` and `getArtThreadFromEnv()`.
const kAccFastNative = 0x00080000;
// ART marks the address of a frame in the lowest bits.
const FRAME_MASK = ptr(3).not();
let nativeThreadState: number | undefined;

// It is in the upper half of the first word.
const stateOfThread = (thread: NativePointer): number => thread.add(2).readU16();

export function rememberNativeThreadState(): void {
  nativeThreadState = stateOfThread(getArtThreadFromEnv(Java.vm.getEnv()));
}

export function hasFrameOfNativeMethod(env: Java.Env, sp: NativePointer): boolean {
  const thread = getArtThreadFromEnv(env);
  if (nativeThreadState === undefined || stateOfThread(thread) === nativeThreadState) return true;
  const frame = thread.add(getArtThreadSpec(Java.vm).offset.managedStack).readPointer().and(FRAME_MASK);
  if (frame.compare(sp) < 0) return false;
  try {
    return isFastNativeMethod(frame.readPointer());
  } catch {
    return false;
  }
}

// The memory can hold anything. Only a method starts with its class, which is an object of `java.lang.Class`, like that class itself.
function isFastNativeMethod(method: NativePointer): boolean {
  const classOfClass = ptr(method.readU32()).readU32();
  if (ptr(classOfClass).readU32() !== classOfClass) return false;
  const flags = method.add(getArtMethodSpec(Java.vm).offset.accessFlags).readU32();
  return (flags & kAccNative) !== 0 && (flags & kAccFastNative) !== 0;
}

// The functions of ART that the workarounds above leave out if it doesn't have them, and what can happen then (artChecks.ts).
export const ART_FUNCTIONS: readonly { symbols: readonly string[]; without: string }[] = [
  { symbols: [WAIT_FOR_GC_TO_COMPLETE_SYMBOL], without: "the first hook can crash the app during a garbage collection" },
  { symbols: [MAKE_VISIBLY_INITIALIZED_SYMBOL], without: "hooks on static methods can get lost" },
  {
    symbols: [ENTER_GC_CRITICAL_SECTION_SYMBOL, LEAVE_GC_CRITICAL_SECTION_SYMBOL],
    without: "looking for classes can block the app during a garbage collection",
  },
  { symbols: [SUSPEND_ALL_SYMBOL, RESUME_ALL_SYMBOL], without: "installing or removing a hook can crash the app" },
];
