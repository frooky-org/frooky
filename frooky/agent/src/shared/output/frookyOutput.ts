import type { FrookyMetadata, Platform } from "../frookyMetadata";

/**
 * A whole number, e.g. a process ID or an error number.
 *
 * @asType integer
 * @public
 */
export type OutputInteger = number;

/**
 * A non-negative whole number, e.g. a count of recorded or filtered calls.
 *
 * @asType integer
 * @minimum 0
 * @public
 */
export type NonNegativeInteger = number;

/**
 * Any JSON value inside a decoded argument or return value.
 *
 * @public
 */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/**
 * Kind of hook that recorded a call or changed state.
 *
 * @public
 */
export type HookKind = "java" | "objc" | "swift" | "native";

/**
 * Whether a Java or Swift method is an instance method or a static/class method.
 *
 * @public
 */
export type MethodType = "static" | "instance";

/**
 * Kind of Swift nominal type (iOS, preview).
 *
 * @public
 */
export type SwiftTypeKind = "class" | "struct" | "enum" | "protocol";

/**
 * JavaScript runtime inside Frida.
 *
 * @public
 */
export type JsRuntime = "qjs" | "v8";

/**
 * Whether a hook file was loaded at the start of the session or reloaded after a change.
 *
 * @public
 */
export type HookFileState = "loaded" | "reloaded";

/**
 * State of a hook at the end of a session.
 *
 * @public
 */
export type HookSummaryState = "hooked" | "waiting" | "notFound" | "skipped";

/**
 * State of a hook in a `hook` record.
 *
 * @public
 */
export type HookState = HookSummaryState | "removed";

/**
 * Why walking the stack was unsafe in a hooked call and frames were left out.
 *
 * @public
 */
export type UnsafeContext = "signal-stack" | "linker-busy" | "low-stack" | "before-ready" | "critical-native" | "pending-exception";

/**
 * Error number (`errno`) captured when a native function failed.
 *
 * @public
 */
export interface DecodedErrno {
  /** Error number (`errno`). */
  number: OutputInteger;

  /** Symbolic name of the error, e.g. `ENOENT`, or `null` if unknown. */
  name: string | null;

  /** Description of the error from the system, or `null` if unavailable. */
  message: string | null;
}

/**
 * A decoded argument or return value of a hooked call.
 *
 * @public
 */
export interface DecodedValue {
  /** Declared type of the parameter or return value. */
  type: string;

  /** Name of the parameter, if declared or known from the function signature. */
  name?: string;

  /** Value that `set` replaced, when `set` modified this argument or return value. */
  originalValue?: JsonValue;

  /** Decoded value passed to or returned by the call. */
  value?: JsonValue;

  /** Identifies the object (`objectId: true`), as `objectId` does in the events about it. */
  objectId?: string;
}

/**
 * Decoded return value of a hooked call.
 *
 * @public
 */
export interface DecodedReturnValue extends DecodedValue {
  /** Captured `errno` of a failed native call when `errno: true` is enabled (`null` only with `--keep-empty-fields`). */
  errno?: DecodedErrno | null;
}

/**
 * Stack trace of a hooked call, starting with its caller.
 *
 * @public
 */
export interface OutputStackTrace {
  /** Java and Kotlin stack frames (Android). */
  java?: string[];

  /** Native stack frames. */
  native?: string[];

  /** Reason why unsafe stack frames were left out of this call. */
  skipped?: UnsafeContext;
}

/**
 * Versions of Frida on the host, on the device and bundled in the agent.
 *
 * @public
 */
export interface FridaVersions {
  /** Frida version of the Python host. */
  host: string;

  /** Frida version reported by the device (`"unknown"` if unreachable). */
  device: string;

  /** Frida version the injected agent was built with. */
  agent: string;
}

/**
 * Information about the target device.
 *
 * @public
 */
export interface DeviceInfo {
  /** Display name of the device. */
  name?: string;

  /** Operating system family of the target app. */
  platform?: Platform;

  /** Operating system version reported by the device. */
  os?: string;

  /** CPU architecture reported by the device, e.g. `arm64` or `x64`. */
  arch?: string;
}

/**
 * Information about the instrumented target process and app.
 *
 * @public
 */
export interface TargetInfo {
  /** Bundle or package identifier of the app. */
  identifier?: string;

  /** Display name of the app or process. */
  name?: string;

  /** Process ID of the instrumented target. */
  pid?: OutputInteger;

  /** Whether frooky spawned the app (`true`) or attached to a running process (`false`). */
  spawned: boolean;

  /** Marketing version of the app, if reported. */
  version?: string;

  /** Build number or version code of the app, if reported. */
  build?: string;
}

/**
 * Fields common to every record in the output.
 */
interface OutputRecordBase {
  /** Unique identifier of the record (UUID). */
  id: string;

  /** UTC timestamp in ISO 8601 format (`YYYY-MM-DDTHH:mm:ss.sssZ`). */
  timestamp: string;
}

/**
 * First record of a session: versions, runtime, device and target app.
 *
 * @public
 */
export interface SessionStartRecord extends OutputRecordBase {
  /** Discriminator of the record type. */
  type: "session-start";

  /** Version of frooky. */
  frooky: string;

  /** Versions of Frida on the host, on the device and in the agent. */
  frida: FridaVersions;

  /** JavaScript runtime used by Frida. */
  runtime: JsRuntime;

  /** Target device, if reached. */
  device?: DeviceInfo;

  /** Target process and app, if reached. */
  target?: TargetInfo;
}

/**
 * Record written for each loaded or reloaded hook file, with its checksum and `metadata`.
 *
 * @public
 */
export interface HookFileRecord extends OutputRecordBase {
  /** Discriminator of the record type. */
  type: "hook-file";

  /** Whether the file was loaded at session start or reloaded after a change. */
  state: HookFileState;

  /** Identifier referenced in `hookFiles` of `call` records and `hookFile` of `hook` records (`metadata.id`, else `path`). */
  hookFile: string;

  /** Path of the hook file as given on the command line. */
  path: string;

  /** SHA-256 checksum of the hook file in hex. */
  sha256?: string;

  /** Descriptive `metadata` block of the hook file, if present. */
  metadata?: FrookyMetadata;
}

/**
 * Fields that identify a hooked Java or Kotlin method in a `call` event.
 *
 * @public
 */
export interface JavaCallTarget {
  /**
   * Java or Kotlin class whose code ran, e.g. one that implements the interface in the hook file. For an inherited method
   * the class in the hook file, or with a pattern the class of the object.
   */
  javaClass: string;

  /** Superclass that declares the method, only when hooked as an inherited method on a subclass. */
  declaringClass?: string;

  /** Method name, or `$init` for constructors. */
  method: string;

  /** Whether the method is an `instance` or `static` method. */
  methodType: MethodType;
}

/**
 * Fields that identify a Java or Kotlin hook in `hook` and `session-end` records.
 *
 * @public
 */
export interface JavaHookTarget {
  /** Hooked Java or Kotlin class (or pattern if not yet resolved, or if several classes inherit the method). */
  javaClass: string;

  /** Superclass that declares the method, only when hooked as an inherited method on a subclass. */
  declaringClass?: string;

  /** Method name or pattern, `$init` for constructors. */
  method: string;

  /** Whether the method is an `instance` or `static` method (present once installed). */
  methodType?: MethodType;

  /** Parameter types of the overload (present once installed, or when declared in `params`). */
  params?: string[];
}

/**
 * Fields that identify a hooked native function in a `call` event.
 *
 * @public
 */
export interface NativeCallTarget {
  /** Module (shared library or executable) containing the function. */
  module: string;

  /** Exported symbol name, for hooks declared by `symbol`. */
  symbol?: string;

  /** Hex offset from the module base address, for hooks declared by `offset`. */
  offset?: string;

  /** Runtime memory address of the function in hex. */
  address: string;
}

/**
 * Fields that identify a native hook in `hook` and `session-end` records.
 *
 * @public
 */
export interface NativeHookTarget {
  /** Module name (or pattern if not yet resolved). */
  module: string;

  /** Symbol name or pattern, for hooks declared by `symbol`. */
  symbol?: string;

  /** Hex offset from the module base address, for hooks declared by `offset`. */
  offset?: string;

  /** Runtime memory address of the function in hex (present once installed). */
  address?: string;
}

/**
 * Fields that identify a hooked Objective-C method in a `call` event (iOS).
 *
 * @public
 */
export interface ObjcCallTarget {
  /**
   * Objective-C class whose code ran, e.g. a private subclass of `NSData` or one that implements the protocol in the hook
   * file. For an inherited method the class or the protocol in the hook file, or with a pattern the class of the object.
   */
  objcClass: string;

  /** Superclass that implements the method, only when hooked as an inherited method on a subclass. */
  declaringClass?: string;

  /** Method as in a hook file: `-` (instance method) or `+` (class method) and the selector, e.g. `-setObject:forKey:`. */
  method: string;
}

/**
 * Fields that identify an Objective-C hook in `hook` and `session-end` records (iOS).
 *
 * @public
 */
export interface ObjcHookTarget {
  /** Hooked Objective-C class (or pattern or protocol if not yet resolved, or if several classes inherit the method). */
  objcClass: string;

  /** Superclass that implements the method, only when hooked as an inherited method on a subclass. */
  declaringClass?: string;

  /** Method as in a hook file, e.g. `-setObject:forKey:` (or pattern if not yet resolved). */
  method: string;
}

/**
 * Fields that identify a hooked Swift method in a `call` event (iOS, preview).
 *
 * @public
 */
export interface SwiftCallTarget {
  /**
   * Module-qualified name of the Swift type whose code ran, including concrete generic arguments of the call. For an
   * inherited method the type or the protocol in the hook file, or with a pattern the class of the object.
   */
  swiftType: string;

  /** Superclass or protocol that has the code of the method, only when hooked on a type that inherits it. */
  declaringClass?: string;

  /** Whether the Swift type is a `class`, `struct`, `enum` or `protocol`. */
  swiftKind: SwiftTypeKind;

  /** Swift method name with argument labels, e.g. `authenticate(user:password:)` or `init()`. */
  method: string;

  /** Whether the method is `instance` or `static` (includes `class` methods). */
  methodType: MethodType;

  /** Mangled Swift symbol without a leading `_`, when present in the binary's symbol table. */
  symbol?: string;
}

/**
 * Fields that identify a Swift hook in `hook` and `session-end` records (iOS, preview).
 *
 * @public
 */
export interface SwiftHookTarget {
  /** Swift type name (or pattern if not yet resolved, or if several classes inherit the method). */
  swiftType: string;

  /** Superclass or protocol that has the code of the method, only when hooked on a type that inherits it. */
  declaringClass?: string;

  /** Whether the Swift type is a `class`, `struct`, `enum` or `protocol` (present once installed). */
  swiftKind?: SwiftTypeKind;

  /** Swift method name, pattern or mangled symbol. */
  method: string;

  /** Whether the method is `instance` or `static` (present once installed). */
  methodType?: MethodType;

  /** Mangled Swift symbol without a leading `_`, when present in the binary's symbol table. */
  symbol?: string;

  /** Parameter types of the overload (present once installed, or when declared in `params`). */
  params?: string[];
}

/**
 * Target fields of any `call` event.
 */
export type CallTarget = JavaCallTarget | NativeCallTarget | ObjcCallTarget | SwiftCallTarget;

/**
 * Target fields of any `hook` record or `session-end` hook summary row.
 */
export type HookTarget = JavaHookTarget | NativeHookTarget | ObjcHookTarget | SwiftHookTarget;

/**
 * Common fields of a `hook` state-change record.
 */
interface HookRecordBase extends OutputRecordBase {
  /** Discriminator of the record type. */
  type: "hook";

  /** New state of the hook. */
  state: HookState;

  /** Identifier of the hook file that owns this hook. */
  hookFile?: string;

  /** Class, module or implementation of a method not yet loaded, when `state` is `"waiting"`. */
  waitsFor?: string;

  /** Why the hook was skipped or could not be found, when known. */
  reason?: string;
}

/**
 * State change of a Java or Kotlin hook.
 *
 * @public
 */
export interface JavaHookRecord extends HookRecordBase, JavaHookTarget {
  /** Hook kind. */
  kind: "java";
}

/**
 * State change of a native (C/C++) hook.
 *
 * @public
 */
export interface NativeHookRecord extends HookRecordBase, NativeHookTarget {
  /** Hook kind. */
  kind: "native";
}

/**
 * State change of an Objective-C hook (iOS).
 *
 * @public
 */
export interface ObjcHookRecord extends HookRecordBase, ObjcHookTarget {
  /** Hook kind. */
  kind: "objc";
}

/**
 * State change of a Swift hook (iOS, preview; fields may change before 1.0.0).
 *
 * @public
 */
export interface SwiftHookRecord extends HookRecordBase, SwiftHookTarget {
  /** Hook kind. */
  kind: "swift";
}

/**
 * Record written whenever a hook changes state (`hooked`, `waiting`, `notFound`, `skipped` or `removed`).
 *
 * @public
 */
export type HookRecord = JavaHookRecord | NativeHookRecord | ObjcHookRecord | SwiftHookRecord;

/**
 * What a hooked method or function threw.
 *
 * @public
 */
export interface DecodedException {
  /**
   * The class of a Java exception, the name of an Objective-C exception, the type of a C++ exception or a Swift error, or the
   * domain of an `NSError`.
   */
  type: string;

  /** What the exception says, if it says anything. */
  value?: string;
}

/**
 * Common fields of a recorded `call` event.
 */
interface CallRecordBase extends OutputRecordBase {
  /** Discriminator of the record type. */
  type: "call";

  /** Identifiers of the hook files whose hooks recorded this call with identical output. */
  hookFiles?: string[];

  /** Arguments decoded on entry (`direction: in` or `inout`). */
  argsIn?: DecodedValue[];

  /** Arguments decoded on return (`direction: out` or `inout`). */
  argsOut?: DecodedValue[];

  /** Return value of the call (absent for `void` by default, and absent when `exception` is set). */
  returnValue?: DecodedReturnValue;

  /** Uncaught exception or error that left the call, instead of a `returnValue`. */
  exception?: DecodedException;

  /** Captured stack trace of the call, when stack traces are enabled. */
  stackTrace?: OutputStackTrace;
}

/**
 * Recorded call to a Java or Kotlin method (Android).
 *
 * @public
 */
export interface JavaCallRecord extends CallRecordBase, JavaCallTarget {
  /** Hook kind. */
  kind: "java";

  /** The object that the method was called on, by its identity hash code in hex. Not for a static method. */
  objectId?: string;

  /** The class of the object, only if it isn't `javaClass`, e.g. a subclass that inherits the method. */
  objectClass?: string;
}

/**
 * Recorded call to a native (C/C++) function.
 *
 * @public
 */
export interface NativeCallRecord extends CallRecordBase, NativeCallTarget {
  /** Hook kind. */
  kind: "native";
}

/**
 * Recorded call to an Objective-C method (iOS).
 *
 * @public
 */
export interface ObjcCallRecord extends CallRecordBase, ObjcCallTarget {
  /** Hook kind. */
  kind: "objc";

  /** The object that the method was called on, by its address. Not for a class method. */
  objectId?: string;

  /** The class of the object, only if it isn't `objcClass`, e.g. a subclass that inherits the method. */
  objectClass?: string;
}

/**
 * Recorded call to a Swift method (iOS, preview; fields may change before 1.0.0).
 *
 * @public
 */
export interface SwiftCallRecord extends CallRecordBase, SwiftCallTarget {
  /** Hook kind. */
  kind: "swift";

  /** The instance of a class that the method was called on, by its address. Not for a static method, a struct or an enum. */
  objectId?: string;

  /**
   * The class of the object, or the type that uses the code of a protocol, only if it isn't `swiftType`, e.g. a subclass that
   * inherits the method.
   */
  objectClass?: string;
}

/**
 * Event record written for a hooked method or function call.
 *
 * @public
 */
export type CallRecord = JavaCallRecord | NativeCallRecord | ObjcCallRecord | SwiftCallRecord;

/**
 * Common fields of a hook entry in `session-end.hooks`.
 */
interface HookSummaryBase {
  /** Identifier of the hook file that owns this hook. */
  hookFile?: string;

  /** Final state of the hook at the end of the session. */
  state: HookSummaryState;

  /** Number of calls recorded by this hook. */
  recorded: NonNegativeInteger;

  /** Number of calls dropped by this hook's filters. */
  filtered: NonNegativeInteger;

  /**
   * Number of calls without an event because they were made while frooky recorded another call, by a `toString()` of the app
   * or by frooky itself, or while frooky checked the installed hooks. Only if there were any.
   */
  unrecorded?: NonNegativeInteger;

  /** Class, module or implementation of a method still not loaded when the session ended, if `state` is `"waiting"`. */
  waitsFor?: string;

  /** Why the hook was skipped or not found, when known. */
  reason?: string;
}

/**
 * Summary of a Java or Kotlin hook at session end.
 *
 * @public
 */
export interface JavaHookSummary extends HookSummaryBase, JavaHookTarget {
  /** Hook kind. */
  kind: "java";
}

/**
 * Summary of a native (C/C++) hook at session end.
 *
 * @public
 */
export interface NativeHookSummary extends HookSummaryBase, NativeHookTarget {
  /** Hook kind. */
  kind: "native";
}

/**
 * Summary of an Objective-C hook at session end (iOS).
 *
 * @public
 */
export interface ObjcHookSummary extends HookSummaryBase, ObjcHookTarget {
  /** Hook kind. */
  kind: "objc";
}

/**
 * Summary of a Swift hook at session end (iOS, preview; fields may change before 1.0.0).
 *
 * @public
 */
export interface SwiftHookSummary extends HookSummaryBase, SwiftHookTarget {
  /** Hook kind. */
  kind: "swift";
}

/**
 * Summary of one hook in `session-end.hooks`.
 *
 * @public
 */
export type HookSummaryRow = JavaHookSummary | NativeHookSummary | ObjcHookSummary | SwiftHookSummary;

/**
 * Last record of a session: why it ended, its duration and the call counts of each hook.
 *
 * @public
 */
export interface SessionEndRecord extends OutputRecordBase {
  /** Discriminator of the record type. */
  type: "session-end";

  /** Why the session ended, e.g. `"user-interrupt"`, `"error"` or `"process-terminated"`. */
  reason: string;

  /** Error or crash summary when the session ended due to an error or crash. */
  message?: string;

  /** Seconds since frooky attached to the target app. */
  duration?: number;

  /** Final state and call counts of each hook (omitted if the target process was already gone). */
  hooks?: HookSummaryRow[];
}

/**
 * One record (one line) of frooky's NDJSON output (`output.ndjson`). Does not cover `--minimal` output, which omits
 * session records and record metadata for compact human reading.
 *
 * @public
 */
export type OutputRecord = SessionStartRecord | HookFileRecord | HookRecord | CallRecord | SessionEndRecord;
