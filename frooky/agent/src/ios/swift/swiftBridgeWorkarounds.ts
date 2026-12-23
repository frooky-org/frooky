import ObjC from "frida-objc-bridge";
import type { SwiftValue, SwiftValueObject } from "frida-swift-bridge";
import type { ClassMetadata, TypeExpr } from "frida-swift-bridge/abi";
import {
  asSwiftObject,
  buildGenericMetadata,
  enumerateClassFields,
  enumerateFields,
  enumerateInstanceFields,
  enumerateTupleElements,
  existentialRepresentation,
  fieldTypeIn,
  findType,
  Metadata,
  MetadataKind,
  metadataOf,
  getUnlabelledTupleTypeMetadata,
  parseTypeExpr,
  projectErrorExistential,
  resolveType,
  resolveTypeByMangledName,
  setEnumTag,
  shouldPassIndirectly,
  typeName,
  ValueInstance,
  writeValue,
} from "frida-swift-bridge/abi";
import { D_REGISTERS, S_REGISTERS } from "../../shared/gum/nativeFloatArgs";
import { isSwiftBridgeObject, typeBridgesToObjc } from "./decoders/swiftBridging";
import { plainReaderOf, SwiftArray, SwiftData, SwiftHashTable, valueAt, valueInOptionalAt } from "./decoders/swiftMemoryReaders";
import { classInfo } from "../objc/decoders/objcClassInfo";
import { ownFieldsOf } from "../objc/decoders/objcFields";
import { isPreparedByGumGraft } from "../appImports";
import type { SwiftAttachCallbacks } from "./hook/swiftHook";
import type { ImportedCKind } from "../native/decoders/importedCTypes";
import { decodeImportedCMemory, importedCKindOf } from "../native/decoders/importedCTypes";
import type { SwiftMethodSignature } from "./swiftMethodDeclaration";
import { isInout, returnsVoid, withoutInout } from "./swiftMethodDeclaration";
import { unwrapOptionalTypeDeclaration } from "./swiftTypeNames";
import { mangledNameAt } from "./swiftMethodSymbols";

// Numbered workarounds for bugs of frida-swift-bridge 4.0.0-preview.1; remove each section once fixed upstream.
// Keep each `Issue N` block self-contained (upstream file/function, root cause, and fix) for upstream PRs:
//   - Issue 1: `Swift.Interceptor` `decodeBorrowedValue()` omits `MetadataKind.Optional` unwrapping
//   - Issue 2: `resolveObjCType()` fails on metadata-less `__C.*` C enums, option sets, and typed constants
//   - Issue 3: `PRIMITIVE_READERS` omits `Swift.Character` and `CGFloat`, surfacing `{ _str: string }` and `{ native: number }`
//   - Issue 4: `parsedSignatureAt()` can't parse the name of a class method's dispatch thunk
//   - Issue 5: `attach()` and `attachAsync()` decode the arguments of every call, also of one the hook doesn't record
//   - Issue 6: `attach()` looks up how each value is passed again in every call
//   - Issue 7: `attachAsync()` creates machine code to see a call complete, which iOS forbids without a jailbreak
//   - Issue 8: `parseTypeExpr()` and `parseSwiftSignature()` reject private types and misread `sending` closures
//   - Issue 9: `enumerateClassFields()` gives wrong offsets if a superclass of Objective-C has grown
//   - Issue 10: `readValue()` gives `null` for typed pointers, closures and Core Foundation objects
//   - Issue 11: `projectErrorExistential()` gives an address that is freed for an `NSError`
//   - Issue 12: `$call()` and `writeValue()` create machine code, which iOS forbids without a jailbreak
//   - Issue 13: `Swift.Interceptor` gives a struct of `String`s without its methods

// Issue 1 (frida-swift-bridge `runtime/interceptor.ts`: `decodeBorrowedValue()`):
//   Symptom: `Swift.Interceptor` delivers `Optional<T>` arguments and return values as `"none"` / `{ some: value }` for
//     POD payloads and as an un-unwrapped `SwiftValueObject` of `Swift.Optional<T>` for non-POD payloads (e.g. `URL?`),
//     inconsistent with `decodeReturn()` in `runtime/method.ts` (which returns `null` or the unwrapped `T`).
//   Root cause: `decodeBorrowedValue()` handles `Tuple`, `Class`, `ObjCClassWrapper`, `embedsManagedReference()`, and
//     `readValue()`, but omits a `MetadataKind.Optional` branch.
//   Upstream PR: Add a `MetadataKind.Optional` branch to `decodeBorrowedValue()` in `runtime/interceptor.ts` using
//     `readEnumCase()` (plus `projectEnumData()`/`projectBox()` on a scratch copy for indirect payloads) to return `null`
//     for `.none` and recursively `decodeBorrowedValue(payloadType, payloadAddr)` for `.some`.
export function unwrapInterceptorValue(raw: unknown, declaredType: string): unknown {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number" || typeof raw === "boolean") return raw;
  if (raw instanceof SwiftData || raw instanceof SwiftArray || raw instanceof SwiftHashTable) return raw;
  if (isSwiftBridgeObject(raw) && raw.$kind === "value" && raw.$type.name.startsWith("Swift.Optional<")) {
    const inner = unwrapOptionalTypeDeclaration(declaredType) ?? unwrapOptionalTypeDeclaration(raw.$type.name) ?? "";
    return unwrapInterceptorValue(valueInOptionalAt(metadataOf(raw.$type), raw.$handle), inner);
  }
  const innerType = unwrapOptionalTypeDeclaration(declaredType);
  if (innerType === undefined) return raw;
  if (raw === "none") return null;
  if (typeof raw === "object" && !isSwiftBridgeObject(raw) && !(raw instanceof NativePointer) && !Array.isArray(raw)) {
    const entries = Object.entries(raw as Record<string, unknown>);
    if (entries.length === 1 && entries[0][0] === "some") {
      return unwrapInterceptorValue(entries[0][1], innerType);
    }
  }
  return raw;
}
// Issue 2 (frida-swift-bridge `runtime/symbolication.ts`: `resolveObjCType()` / `resolveType()`, `runtime/interceptor.ts`):
//   Symptom: `Swift.Interceptor.attach()` throws `Error: could not resolve type: __C.<Name>` on any Swift function whose
//     demangled signature mentions an imported C enum, `NS_OPTIONS` option set, or `NS_STRING_ENUM` / typed C constant
//     (e.g. `__C.NSDataWritingOptions`, `__C.NSURLRequestCachePolicy`, `__C.SecTrustResultType`).
//   Root cause: `resolveObjCType()` only resolves `__C.<Name>` when it is a registered ObjC class, ObjC protocol, or has
//     a Swift nominal descriptor in `__swift5_types`. Apple SDK frameworks emit no Swift descriptors for plain C enums,
//     option sets, or bridged C typedefs unless reflected in metadata.
//   Upstream PR: Add a `Swift.registerCType(name, scalarKind)` API (or built-in Darwin SDK C-type table) consulted by
//     `resolveObjCType()` / `planType()` in `runtime/symbolication.ts` and `runtime/interceptor.ts` so `__C.*` scalars
//     and bridged object pointers lower directly through `ArgumentAllocator` without aborting `attach()`.
// The bridge doesn't see that an Optional of an `Any` or a protocol is passed by its address, as these are.
function isPassedByAddress(metadata: Metadata): boolean {
  if (metadata.kind !== MetadataKind.Optional) return shouldPassIndirectly(metadata);
  return shouldPassIndirectly(metadata) || isPassedByAddress(new Metadata(metadata.genericArguments.readPointer()));
}

type FallbackScalar = { offset: number; size: number; cls: "int" | "float" | "double" };

type FallbackPlan =
  | { kind: "importedC"; cKind: ImportedCKind; optional: boolean }
  | { kind: "inout"; metadata: Metadata }
  | { kind: "indirect"; metadata: Metadata }
  | { kind: "direct"; metadata: Metadata; scalars: FallbackScalar[] };

function floatClassOf(metadata: Metadata): "float" | "double" | null {
  if (metadata.kind !== MetadataKind.Struct) return null;
  const name = metadata.description.fullTypeName;
  if (name === "Swift.Double" || name === "Swift.Float64") return "double";
  if (name === "Swift.Float" || name === "Swift.Float32") return "float";
  return null;
}

function* scalarLeavesOf(metadata: Metadata, offset: number): Generator<{ offset: number; size: number; cls: "bytes" | "float" | "double" }> {
  const fp = floatClassOf(metadata);
  if (fp !== null) {
    yield { offset, size: metadata.valueWitnesses.size, cls: fp };
    return;
  }
  if (metadata.kind === MetadataKind.Struct) {
    const vectorOffset = metadata.description.handle.add(0x18).readU32();
    if (vectorOffset !== 0) {
      const offsets = metadata.handle.add(vectorOffset * Process.pointerSize);
      const fields = [...enumerateFields(metadata.description)];
      if (fields.length > 0) {
        let resolvedAll = true;
        const resolved = fields.map((f, i) => {
          const t = fieldTypeIn(metadata, f);
          if (!t) resolvedAll = false;
          return { type: t!, offset: offsets.add(i * 4).readU32() };
        });
        if (resolvedAll) {
          for (const m of resolved) yield* scalarLeavesOf(m.type, offset + m.offset);
          return;
        }
      }
    }
  } else if (metadata.kind === MetadataKind.Tuple) {
    const elements = [...enumerateTupleElements(metadata)];
    if (elements.length > 0) {
      for (const e of elements) yield* scalarLeavesOf(e.type, offset + e.offset);
      return;
    }
  } else if (metadata.kind === MetadataKind.Enum) {
    const cases = [...enumerateFields(metadata.description)];
    if (cases.length === 1 && cases[0].mangledTypeName !== null && !cases[0].isIndirectCase) {
      const payload = fieldTypeIn(metadata, cases[0]);
      if (payload) {
        yield* scalarLeavesOf(payload, offset);
        return;
      }
    }
  }
  const size = metadata.valueWitnesses.size;
  if (size > 0) yield { offset, size, cls: "bytes" };
}

function loweredScalarsOf(metadata: Metadata): FallbackScalar[] {
  const out: FallbackScalar[] = [];
  let run: { begin: number; end: number } | null = null;
  const flush = (begin: number, end: number) => {
    while (begin < end) {
      const localEnd = Math.min(end, (Math.floor(begin / 8) + 1) * 8);
      let size = 1;
      while (Math.floor(begin / size) * size + size < localEnd) size *= 2;
      out.push({ offset: Math.floor(begin / size) * size, size, cls: "int" });
      begin = localEnd;
    }
  };
  for (const leaf of scalarLeavesOf(metadata, 0)) {
    if (leaf.cls === "bytes" && run !== null && Math.floor((run.end - 1) / 8) === Math.floor(leaf.offset / 8)) {
      run.end = leaf.offset + leaf.size;
      continue;
    }
    if (run !== null) {
      flush(run.begin, run.end);
      run = null;
    }
    if (leaf.cls === "bytes") run = { begin: leaf.offset, end: leaf.offset + leaf.size };
    else out.push({ offset: leaf.offset, size: leaf.size, cls: leaf.cls });
  }
  if (run !== null) flush(run.begin, run.end);
  return out;
}

// The mangled names of the types that have no descriptor.
const MANGLED_NAMES: Record<string, string> = { Any: "yp", "Swift.AnyObject": "yXl" };

function resolveMetadataExpr(expr: TypeExpr): Metadata | null {
  if (expr.kind === "nominal") {
    const mangledName = MANGLED_NAMES[expr.name];
    if (mangledName) return resolveTypeByMangledName({ address: Memory.allocUtf8String(mangledName), length: mangledName.length });
    if (expr.args.length === 0) return resolveType(expr.name);
    const desc = findType(expr.name);
    if (!desc) return null;
    const args = expr.args.map(resolveMetadataExpr);
    if (args.some((a) => a === null)) return null;
    return buildGenericMetadata(desc, args as Metadata[]);
  }
  if (expr.kind === "optional") {
    const optionalDesc = findType("Swift.Optional");
    const wrapped = resolveMetadataExpr(expr.wrapped);
    return optionalDesc && wrapped ? buildGenericMetadata(optionalDesc, [wrapped]) : null;
  }
  if (expr.kind === "existential") return resolveType(expr.text);
  if (expr.kind === "tuple") {
    const elements = expr.elements.map(({ type }) => resolveMetadataExpr(type));
    return elements.length > 0 && elements.every((element) => element !== null) ? getUnlabelledTupleTypeMetadata(elements) : null;
  }
  return null;
}

function planFallbackType(rawType: string): FallbackPlan {
  const inout = isInout(rawType);
  const clean = withoutInout(rawType).trim();
  const unwrapped = unwrapOptionalTypeDeclaration(clean);
  const directCKind = importedCKindOf(clean);
  if (!inout && directCKind) return { kind: "importedC", cKind: directCKind, optional: false };
  const optCKind = unwrapped ? importedCKindOf(unwrapped) : undefined;
  if (!inout && optCKind) return { kind: "importedC", cKind: optCKind, optional: true };

  const parsed = parseTypeExpr(clean);
  const metadata = parsed ? resolveMetadataExpr(parsed) : resolveType(clean);
  if (!metadata) throw new Error(`could not resolve type: ${clean}`);
  if (inout) return { kind: "inout", metadata };
  if (metadata.kind !== MetadataKind.Class && metadata.kind !== MetadataKind.ObjCClassWrapper && isPassedByAddress(metadata)) {
    return { kind: "indirect", metadata };
  }
  return { kind: "direct", metadata, scalars: loweredScalarsOf(metadata) };
}

const ARM64_X = ["x0", "x1", "x2", "x3", "x4", "x5", "x6", "x7"];

function readImportedCFromRegs(
  ctx: Record<string, NativePointer | number>,
  cKind: ImportedCKind,
  optional: boolean,
  next: { gp: number; fp: number },
): unknown {
  if (cKind === "float" || cKind === "double") {
    if (optional) {
      // Optional<Float/Double> lowers payload + tag in GP registers as an enum with no extra inhabitants.
      if (next.gp + 2 > 8) throw new Error("stack arguments are unsupported in __C fallback");
      const rawBits = ctx[ARM64_X[next.gp++]] as NativePointer;
      const tag = ctx[ARM64_X[next.gp++]] as NativePointer;
      if ((Number(tag.and(1)) & 1) !== 0) return null;
      const buf = Memory.alloc(8).writePointer(rawBits);
      return cKind === "float" ? buf.readFloat() : buf.readDouble();
    }
    if (next.fp >= 8) throw new Error("stack FP arguments are unsupported in __C fallback");
    return ctx[(cKind === "float" ? S_REGISTERS : D_REGISTERS)[next.fp++]];
  }
  if (next.gp >= 8) throw new Error("stack GP arguments are unsupported in __C fallback");
  const first = ctx[ARM64_X[next.gp++]] as NativePointer;
  if (cKind === "object") {
    return first.isNull() ? null : first;
  }
  if (optional) {
    if (next.gp >= 8) throw new Error("stack GP arguments are unsupported in __C fallback");
    const tag = ctx[ARM64_X[next.gp++]] as NativePointer;
    if ((Number(tag.and(1)) & 1) !== 0) return null;
  }
  const buf = Memory.alloc(8).writePointer(first);
  return decodeImportedCMemory(cKind, buf);
}

function readScalarsFromRegs(
  ctx: Record<string, NativePointer | number>,
  metadata: Metadata,
  scalars: FallbackScalar[],
  next: { gp: number; fp: number },
): unknown {
  const words = Math.max(1, Math.ceil(metadata.valueWitnesses.size / 8));
  const scratch = Memory.alloc(words * 8);
  for (const scalar of scalars) {
    const at = scratch.add(scalar.offset);
    if (scalar.cls === "double") {
      if (next.fp >= 8) throw new Error("stack FP arguments are unsupported in __C fallback");
      at.writeDouble(ctx[D_REGISTERS[next.fp++]] as number);
    } else if (scalar.cls === "float") {
      if (next.fp >= 8) throw new Error("stack FP arguments are unsupported in __C fallback");
      at.writeFloat(ctx[S_REGISTERS[next.fp++]] as number);
    } else {
      if (next.gp >= 8) throw new Error("stack GP arguments are unsupported in __C fallback");
      const word = Memory.alloc(8).writePointer(ctx[ARM64_X[next.gp++]] as NativePointer);
      Memory.copy(at, word, Math.min(scalar.size, 8));
    }
  }
  return valueAt(metadata, scratch);
}
export function isUnresolvedImportedCType(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("could not resolve type: __C.") && Process.arch === "arm64";
}

export function attachWithImportedCFallback(
  address: NativePointer,
  signature: SwiftMethodSignature,
  callbacks: SwiftAttachCallbacks,
): InvocationListener {
  const argPlans = signature.argTypeNames.map(planFallbackType);
  const retPlan = returnsVoid(signature) ? undefined : planFallbackType(signature.retTypeName);
  const captureX8 = retPlan?.kind === "indirect";

  return Interceptor.attach(address, {
    onEnter:
      callbacks.onEnter || captureX8
        ? function () {
            const regs = this.context as unknown as Record<string, NativePointer | number>;
            if (captureX8) this.indirectReturn = regs.x8 as NativePointer;
            if (!callbacks.onEnter) return;
            const next = { gp: 0, fp: 0 };
            const values = argPlans.map((plan) => {
              if (plan.kind === "importedC") return readImportedCFromRegs(regs, plan.cKind, plan.optional, next);
              if (plan.kind === "inout" || plan.kind === "indirect") {
                if (next.gp >= 8) throw new Error("stack GP arguments are unsupported in __C fallback");
                const ptr = regs[ARM64_X[next.gp++]] as NativePointer;
                return plan.kind === "inout" ? asSwiftObject(ValueInstance.borrow(plan.metadata, ptr)) : valueAt(plan.metadata, ptr);
              }
              return readScalarsFromRegs(regs, plan.metadata, plan.scalars, next);
            });
            callbacks.onEnter.call(this, values);
          }
        : undefined,
    onLeave: callbacks.onLeave
      ? function () {
          const regs = this.context as unknown as Record<string, NativePointer | number>;
          const errorPtr = signature.throws ? (regs.x21 as NativePointer) : NULL;
          if (!errorPtr.isNull()) {
            callbacks.onLeave!.call(this, null, errorPtr);
            return;
          }
          if (!retPlan) {
            callbacks.onLeave!.call(this, null);
            return;
          }
          const next = { gp: 0, fp: 0 };
          let retval: unknown;
          if (retPlan.kind === "importedC") {
            retval = readImportedCFromRegs(regs, retPlan.cKind, retPlan.optional, next);
          } else if (retPlan.kind === "indirect") {
            retval = valueAt(retPlan.metadata, (this.indirectReturn as NativePointer) ?? NULL);
          } else if (retPlan.kind === "direct") {
            retval = readScalarsFromRegs(regs, retPlan.metadata, retPlan.scalars, next);
          }
          callbacks.onLeave!.call(this, retval);
        }
      : undefined,
  });
}

// Issue 3 (frida-swift-bridge `abi/instance.ts`: `PRIMITIVE_READERS` / `PRIMITIVE_WRITERS` / `PRIMITIVE_VALIDATORS`):
//   Symptom: `Swift.Character` arguments, return values, and collection elements arrive from `readValue()`, `$fields`,
//     and `$container()` as `{ _str: "A" }` field objects instead of JS strings, and a `CGFloat` as `{ native: 1.5 }`.
//   Root cause: `PRIMITIVE_READERS` registers `"Swift.String": (p) => readString(p)` and the standard library scalar
//     structs, but omits `"Swift.Character"` (`@frozen public struct Character { var _str: String }`) and
//     `CGFloat` (`@frozen public struct CGFloat { var native: Double }`), so `readValue()` falls through to
//     `enumerateInstanceFields()`.
//   Upstream PR: Add `"Swift.Character": (p) => readString(p)` and `"CoreGraphics.CGFloat": (p) => p.readDouble()`, which some
//     iOS versions name `CoreFoundation.CGFloat` (and matching writers/validators) in `abi/instance.ts`.
export function unwrapSwiftCharacter(raw: unknown): string | undefined {
  const source = isSwiftBridgeObject(raw) && raw.$kind === "value" ? raw.$fields : raw;
  if (typeof source === "string") return source;
  if (source !== null && typeof source === "object" && "_str" in source) {
    const str = (source as Record<string, unknown>)._str;
    if (typeof str === "string") return str;
  }
  return undefined;
}

export const unwrapCGFloat = (value: unknown): number => (typeof value === "number" ? value : (value as { native: number }).native);

// Issue 4 (frida-swift-bridge `runtime/interceptor.ts`: `parsedSignatureAt()`):
//   Symptom: `Swift.Interceptor.attach()` throws `Error: could not parse signature: dispatch thunk of <method>` on the
//     dispatch thunk (`...Tj`) of a class method. Some methods of Apple's frameworks have no other symbol on a device,
//     e.g. `Foundation.JSONEncoder.encode(_:)`.
//   Root cause: `symbolicate()` names the thunk with the prefix `dispatch thunk of `, which `parseSwiftSignature()`
//     rejects, although a thunk takes the arguments of its method in the same registers.
//   Workaround: name the thunk as its method while the bridge attaches, under a module path of its own, as the bridge
//     caches the names of a module by its path.
//   Upstream PR: Strip `dispatch thunk of ` from the demangled name in `parsedSignatureAt()`.
const DISPATCH_THUNK_SUFFIX = "Tj";

export function attachToDispatchThunk<T>(address: NativePointer, attach: () => T): T {
  try {
    return attach();
  } catch (e) {
    if (!(e instanceof Error) || !e.message.startsWith("could not parse signature: dispatch thunk of ")) throw e;
    const thunk = mangledNameAt(address);
    if (!thunk?.endsWith(DISPATCH_THUNK_SUFFIX)) throw e;
    return withSymbolAt(address, thunk.slice(0, -DISPATCH_THUNK_SUFFIX.length), attach);
  }
}

function withSymbolAt<T>(address: NativePointer, name: string, run: () => T): T {
  const process = Process as { findModuleByAddress: (address: NativePointerValue) => Module | null };
  const { findModuleByAddress } = process;
  const target = address.strip();
  const module = {
    path: `${findModuleByAddress(target)?.path}!${name}`,
    enumerateExports: () => [{ type: "function", name, address: target }],
  } as unknown as Module;
  process.findModuleByAddress = (other) => (target.equals(other) ? module : findModuleByAddress(other));
  try {
    return run();
  } finally {
    process.findModuleByAddress = findModuleByAddress;
  }
}

// Issue 5 (frida-swift-bridge `runtime/interceptor.ts`: `attach()` and `attachAsync()`):
//   Symptom: A call that a hook's `callerFilter` drops takes ~40 us, almost as long as one it records.
//   Root cause: The bridge's own `onEnter` locates the generics and `self` and decodes all arguments
//     (`materializeArgs()`) before it calls `callbacks.onEnter`, the first place where a hook can see the return address.
//   Workaround: While the bridge attaches, the global `Interceptor` is one whose `attach()` wraps the bridge's listener, so
//     that a dropped call never reaches it. `Interceptor.attach` itself is read-only.
//   Upstream PR: Add an option `shouldEnter(this: InvocationContext): boolean` to `attach()` and `attachAsync()`, called
//     before `materializeArgs()`.
export function attachWithoutDroppedCalls<T>(dropsCall: (context: InvocationContext) => boolean, attach: () => T): T {
  return attachWithWrappedListener((listener) => withoutDroppedCalls(listener, dropsCall), attach);
}

type InterceptorListener = InvocationListenerCallbacks | InstructionProbeCallback;

function attachWithWrappedListener<T>(wrap: (listener: InterceptorListener) => InterceptorListener, attach: () => T): T {
  const globals = globalThis as { Interceptor: typeof Interceptor };
  const interceptor = globals.Interceptor;
  const attachingThread = Process.getCurrentThreadId();
  globals.Interceptor = Object.create(interceptor, {
    attach: {
      value: (target: NativePointer, listener: InterceptorListener) =>
        interceptor.attach(target, Process.getCurrentThreadId() === attachingThread ? wrap(listener) : listener),
    },
  });
  try {
    return attach();
  } finally {
    globals.Interceptor = interceptor;
  }
}

function withoutDroppedCalls(listener: InterceptorListener, dropsCall: (context: InvocationContext) => boolean): InterceptorListener {
  if (typeof listener === "function") {
    return function (this: InvocationContext, args) {
      if (!dropsCall(this)) listener.call(this, args);
    };
  }
  const { onEnter, onLeave } = listener as ScriptInvocationListenerCallbacks;
  return {
    onEnter(args) {
      if (dropsCall(this)) return;
      if (onLeave) this.isRecorded = true;
      onEnter?.call(this, args);
    },
    ...(onLeave && {
      onLeave(this: InvocationContext, returnValue: InvocationReturnValue) {
        if (this.isRecorded) onLeave.call(this, returnValue);
      },
    }),
  };
}

// Issue 6 (frida-swift-bridge `runtime/interceptor.ts`: `materializeArgs()`, `materializeReturn()`, `exposeSelf()`):
//   Symptom: The bridge adds ~35 us to each call of a hooked function, also if it only takes and returns an `Int`.
//   Root cause: Each call goes through the metadata of every type (`valueWitnesses`, `loweredScalars()`, allocator,
//     scratch memory) and defines `self` and `typeArguments` as new properties of the invocation context.
//   Workaround: Functions that only take and return values `plainReaderOf()` knows, in registers, get a listener of
//     frooky's own. The bridge still reads all others.
//   Upstream PR: Plan registers and readers of all parameters once in `attach()`, and define `self` and `typeArguments` on
//     a prototype.
type Registers = Record<string, NativePointer & number>;
type RegisterReader = (registers: Registers, indirectReturn?: NativePointer) => unknown;

const MAX_DIRECT_SIZE = 4 * 8;
// No other thread can run a script before the value is read from it. The last scalar is written as a whole word.
const scratch = Memory.alloc(MAX_DIRECT_SIZE + 8);
const scratchSecondWord = scratch.add(8);

export function resolveSwiftType(type: string): Metadata | null {
  if (isInout(type)) return null;
  try {
    const parsed = parseTypeExpr(type);
    return parsed && resolveMetadataExpr(parsed);
  } catch {
    // The bridge may still be able to hook the function, and says why if it isn't.
    return null;
  }
}

// The value of an `Any` or a protocol, or one that Objective-C code can decode, e.g. a `URL`, or an `Optional` of these. The
// copy of its memory stays, as the value is an object of the bridge.
function borrowingReaderOf(metadata: Metadata): ((address: NativePointer) => unknown) | undefined {
  const payload = metadata.kind === MetadataKind.Optional ? new Metadata(metadata.genericArguments.readPointer()) : metadata;
  const isAny = payload.kind === MetadataKind.Existential && existentialRepresentation(payload) === "opaque";
  const isBridged = payload.kind === MetadataKind.Struct && !payload.valueWitnesses.isPOD && typeBridgesToObjc(typeName(payload));
  if (!isAny && !isBridged) return undefined;
  const { size } = metadata.typeLayout;
  return (address) => {
    const copy = ValueInstance.borrow(metadata, Memory.dup(address, size));
    return isAny ? valueAt(metadata, copy.handle, copy) : asSwiftObject(copy);
  };
}

const NUMBERS_IN_D_REGISTERS = /^(Swift\.(Double|Float)|Foundation\.Date)$/;

// How to read each value, or undefined if one needs the bridge or is passed on the stack.
function planPlainValues(types: string[], isReturn = false): RegisterReader[] | undefined {
  const readers: RegisterReader[] = [];
  let gp = 0;
  let fp = 0;
  for (const type of types) {
    const metadata = resolveSwiftType(type);
    const read = metadata && (plainReaderOf(metadata) ?? borrowingReaderOf(metadata));
    if (!read) return undefined;
    if (isPassedByAddress(metadata)) {
      const register = ARM64_X[gp];
      if (!isReturn) gp++;
      readers.push((registers, indirectReturn) => read(isReturn ? indirectReturn! : registers[register]));
    } else {
      const scalars = loweredScalarsOf(metadata).map(({ offset, cls }) => {
        const register = cls === "int" ? ARM64_X[gp++] : (cls === "double" ? D_REGISTERS : S_REGISTERS)[fp++];
        return { cls, register, target: scratch.add(offset) };
      });
      if (metadata.typeLayout.size > MAX_DIRECT_SIZE) return undefined;
      const [{ register }] = scalars;
      if (NUMBERS_IN_D_REGISTERS.test(type)) {
        readers.push((registers) => registers[register]);
      } else if (scalars.length <= 2 && scalars.every(({ cls, target }, i) => cls === "int" && target.equals(scratch.add(i * 8)))) {
        // Most values: without the loop below, which takes longer than reading them.
        const second = scalars[1]?.register;
        readers.push((registers) => {
          scratch.writePointer(registers[register]);
          if (second) scratchSecondWord.writePointer(registers[second]);
          return read(scratch);
        });
      } else {
        readers.push((registers) => {
          for (const { cls, register, target } of scalars) {
            if (cls === "int") target.writePointer(registers[register]);
            else if (cls === "double") target.writeDouble(registers[register]);
            else target.writeFloat(registers[register]);
          }
          return read(scratch);
        });
      }
    }
    if (gp > ARM64_X.length || fp > D_REGISTERS.length) return undefined;
  }
  return readers;
}

// Returns undefined if the function needs the bridge.
export function attachToPlainFunction(
  address: NativePointer,
  signature: SwiftMethodSignature,
  callbacks: SwiftAttachCallbacks,
): InvocationListener | undefined {
  if (Process.arch !== "arm64" || signature.isAsync || signature.throwsTypedError) return undefined;
  const readArgs = planPlainValues(signature.argTypeNames);
  const readReturnValue = returnsVoid(signature) ? [] : planPlainValues([signature.retTypeName], true);
  if (!readArgs || !readReturnValue) return undefined;
  const isReturnIndirect = readReturnValue.length > 0 && isPassedByAddress(resolveSwiftType(signature.retTypeName)!);

  const { onEnter, onLeave } = callbacks;
  return Interceptor.attach(address, {
    onEnter:
      onEnter || isReturnIndirect
        ? function () {
            const args: unknown[] = [];
            if (readArgs.length > 0 || isReturnIndirect) {
              const registers = this.context as unknown as Registers;
              if (isReturnIndirect) this.indirectReturn = registers.x8;
              if (!onEnter) return;
              for (let i = 0; i < readArgs.length; i++) args.push(readArgs[i](registers));
            }
            onEnter!.call(this, args);
          }
        : undefined,
    onLeave:
      onLeave &&
      function () {
        const registers = this.context as unknown as Registers;
        if (signature.throws) {
          const error = registers.x21;
          if (!error.isNull()) {
            onLeave.call(this, null, error);
            return;
          }
        }
        onLeave.call(this, readReturnValue.length > 0 ? readReturnValue[0](registers, this.indirectReturn as NativePointer) : null);
      },
  });
}

// Issue 7 (frida-swift-bridge `runtime/interceptor.ts`: `attachAsync()`, `getCompletionTrampoline()`):
//   Symptom: `onComplete` ends the app on an iPhone without a jailbreak (`Process.codeSigningPolicy === "required"`).
//   Root cause: The bridge replaces the address where the caller continues (`ResumeParent` of the call's async context) by a
//     trampoline that it writes at runtime with `Memory.patchCode()`.
//   Workaround: Put the address of the caller's continuation back before the function runs, and attach to the continuation,
//     which gum-graft prepared like every function of the app. Its listener passes the registers to the callback that the
//     bridge's trampoline would call, so the bridge still decodes the result.
//   Upstream PR: Attach to `ResumeParent` in `armCompletion()` if code signing is required.
type AsyncCompletion = (this: { returnAddress: NativePointer }, asyncContext: NativePointer, registers: NativePointer) => unknown;

const RESUME_PARENT_OFFSET = 8;
// The registers as the bridge's trampoline saves them: x0 to x7, d0 to d7, x20.
const SAVED_D_OFFSET = 0x40;
const SAVED_X20_OFFSET = 0x80;
const SAVED_REGISTERS_SIZE = 0x90;

let completeAsyncCall: AsyncCompletion | undefined;
let savedRegisters: NativePointer | undefined;
const callsToComplete = new Set<string>();
const hookedContinuations = new Map<string, boolean>();

// Continuations stay hooked, as calls of several functions can complete in the same one.
function hookContinuation(continuation: NativePointer): boolean {
  const key = continuation.toString();
  const known = hookedContinuations.get(key);
  if (known !== undefined) return known;
  let isHooked = false;
  try {
    // Attaching to a function of iOS succeeds too, but its listener is never called.
    if (isPreparedByGumGraft(continuation)) {
      Interceptor.attach(continuation, function () {
        const registers = this.context as unknown as Registers;
        const asyncContext = registers.x22;
        if (!callsToComplete.delete(asyncContext.toString())) return;
        savedRegisters ??= Memory.alloc(SAVED_REGISTERS_SIZE);
        for (let i = 0; i < 8; i++) {
          savedRegisters.add(i * 8).writePointer(registers[ARM64_X[i]]);
          savedRegisters.add(SAVED_D_OFFSET + i * 8).writeDouble(registers[D_REGISTERS[i]]);
        }
        savedRegisters.add(SAVED_X20_OFFSET).writePointer(registers.x20);
        completeAsyncCall!.call({ returnAddress: this.returnAddress }, asyncContext, savedRegisters);
      });
      // Another thread may complete its call as soon as it finds the continuation in the map.
      Interceptor.flush();
      isHooked = true;
    }
  } catch {
    // The caller records the call without its result.
  }
  hookedContinuations.set(key, isHooked);
  return isHooked;
}

// Takes the callback from the bridge when it creates its trampoline, which stays empty and never runs. Returns how to undo it.
function captureAsyncCompletion(): () => void {
  const globals = globalThis as unknown as { NativeCallback: unknown; Memory: typeof Memory };
  const { NativeCallback: nativeCallback, Memory: memory } = globals;
  globals.NativeCallback = function (callback: AsyncCompletion) {
    completeAsyncCall = callback;
  };
  globals.Memory = Object.create(memory, { patchCode: { value: () => undefined } });
  return () => {
    globals.NativeCallback = nativeCallback;
    globals.Memory = memory;
  };
}

const SKIP_COMPLETION = new Error("the call's completion isn't observed");

// `attach` has to call `Swift.Interceptor.attachAsync()` with an `onEnter` that ends with a call of `arm`. If the call can't
// be seen completing, `arm` throws, which keeps the bridge from observing it, after it called `onUnobservable`.
export function attachAsyncWithoutNewCode(
  attach: (arm: (asyncContext: NativePointer, isRecorded: boolean, onUnobservable: () => void) => void) => InvocationListener,
): InvocationListener {
  let stopCapture: (() => void) | undefined;
  const arm = (asyncContext: NativePointer, isRecorded: boolean, onUnobservable: () => void) => {
    if (!isRecorded) throw SKIP_COMPLETION;
    if (hookContinuation(asyncContext.add(RESUME_PARENT_OFFSET).readPointer().strip())) {
      // Not earlier: decoding the arguments can let other threads run scripts, which must not see the replaced globals.
      if (!completeAsyncCall) stopCapture = captureAsyncCompletion();
      return;
    }
    onUnobservable();
    throw SKIP_COMPLETION;
  };
  return attachWithWrappedListener(
    (listener) => {
      const bridgeListener = listener as InstructionProbeCallback;
      return function (this: InvocationContext, args) {
        const asyncContext = (this.context as unknown as Registers).x22;
        const resumeParent = asyncContext.add(RESUME_PARENT_OFFSET);
        const continuation = resumeParent.readPointer();
        try {
          bridgeListener.call(this, args);
          callsToComplete.add(asyncContext.toString());
        } catch (e) {
          if (e !== SKIP_COMPLETION) throw e;
        } finally {
          stopCapture?.();
          stopCapture = undefined;
          resumeParent.writePointer(continuation);
        }
      };
    },
    () => attach(arm),
  );
}

// Issue 8 (frida-swift-bridge `runtime/type-expr.ts`: `parseTypeExpr()`, `parseSwiftSignature()`):
//   Symptom: both return `null` for a name with a private type, `MyApp.(Token in _52A3...).check(Swift.String) -> Swift.Bool`,
//     or with an extension inside a type, `((extension in Foundation):Swift.String.Comparator)`. For a closure that is
//     `nonisolated(nonsending)` or returns `sending T`, `parseSwiftSignature()` returns more params than the method has.
//   Root cause: the tokenizer knows no `(Name in _<discriminator>)` and no `(extension in Module):` inside a type, and
//     takes `nonisolated`, `nonsending` and `sending` for the names of types.
//   Workaround: `parsedByBridge()` removes the modifiers, and gives the parser a private name and an extension as
//     one identifier each, which it puts back in what the parser returns.
//   Upstream PR: Read a private name as one component of a nominal type, and skip these modifiers and extensions.
const UNPARSED_MODIFIERS = /\bnonisolated\(nonsending\) |\bsending |@\w+(?:\.\w+)+ /g;
const EXTENSION_CONTEXT = /\(extension in (\w+)\):/g;
const MASKED_EXTENSION_CONTEXT = /extension\$in\$(\w+)\$\./g;
const PRIVATE_NAME = /\((?:(\w+) )?in (_[0-9A-F]+)\)/g;
const MASKED_PRIVATE_NAME = /(\w*)\$in\$(_[0-9A-F]+)/g;

function unmasked<T>(parsed: T): T {
  if (typeof parsed === "string") {
    const withExtensions = parsed.replace(MASKED_EXTENSION_CONTEXT, "(extension in $1):");
    return withExtensions.replace(MASKED_PRIVATE_NAME, (_, name, discriminator) => `(${name && `${name} `}in ${discriminator})`) as T;
  }
  if (Array.isArray(parsed)) return parsed.map(unmasked) as T;
  if (parsed === null || typeof parsed !== "object") return parsed;
  return Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, unmasked(value)])) as T;
}

export function parsedByBridge<T>(text: string, parse: (parseable: string) => T): T {
  const parseable = text
    .replace(UNPARSED_MODIFIERS, "")
    .replace(EXTENSION_CONTEXT, "extension$$in$$$1$$.")
    .replace(PRIVATE_NAME, (_, name, discriminator) => `${name ?? ""}$in$${discriminator}`)
    .trim();
  const parsed = parse(parseable);
  return parseable.includes("$in$") ? unmasked(parsed) : parsed;
}

// Issue 9 (frida-swift-bridge `abi/class-metadata.ts`: `enumerateClassFields()`, also behind `readObject()`):
//   Symptom: the fields of a Swift class with a superclass of Objective-C are read a few bytes too early, e.g. those of
//     `SwiftUI.AppSceneDelegate` on a device, which shows wrong values or ends the app.
//   Root cause: if the superclass is larger than in the SDK that the class was built with, the Objective-C runtime moves
//     the fields. It updates the offsets of its instance variables, but not the field offset vector of the Swift metadata.
//   Workaround: `fieldsOfSwiftClass()` takes the offset of the instance variable. Only a class without a superclass of
//     Objective-C has fields that are none, e.g. `$defaultActor`, and these never move.
//   Upstream PR: Read the offsets on Darwin with `ivar_getOffset()`.
export function fieldsOfSwiftClass(cls: ClassMetadata) {
  const offsets = new Map(ownFieldsOf(cls.handle).map(({ name, offset }) => [name, offset]));
  return [...enumerateClassFields(cls)].map(({ field, offset }) => ({ field, offset: offsets.get(field.name) ?? offset }));
}

// Issue 10 (frida-swift-bridge `abi/instance.ts`: `readValue()`, also behind `Swift.Interceptor`):
//   Symptom: an `UnsafePointer<T>` arrives as `{ _rawValue: null }`, as an argument and in a field, e.g. in the class behind
//     `CryptoKit.Insecure.MD5`. A closure or a Core Foundation object in a field or an array arrives as `null`.
//   Root cause: `PRIMITIVE_READERS` has the raw pointers but not the typed ones, whose only field is a `Builtin.RawPointer`.
//     `readValue()` returns `null` for every kind of metadata that it doesn't know: this one, `Function` and `ForeignClass`.
//   Workaround: `addressReaderOf()` reads these as the address that they are. The bridge still reads the arguments of `async`
//     and generic functions, whose typed pointers have an unknown address.
//   Upstream PR: Read `Builtin.RawPointer` and `ForeignClass` as a pointer in `readValue()` and `Function` as
//     `decodeClosure()` of the interceptor does, and throw for any other kind.
const POINTER_TYPES = new Set([
  "Swift.OpaquePointer",
  "Swift.UnsafeRawPointer",
  "Swift.UnsafeMutableRawPointer",
  "Swift.UnsafePointer",
  "Swift.UnsafeMutablePointer",
  "Swift.AutoreleasingUnsafeMutablePointer",
]);

export function addressReaderOf(metadata: Metadata): ((address: NativePointer) => unknown) | undefined {
  if (metadata.kind === MetadataKind.Function) return (address) => ({ function: address.readPointer().strip() });
  const isPointer =
    metadata.kind === MetadataKind.ForeignClass ||
    (metadata.kind === MetadataKind.Struct
      ? POINTER_TYPES.has(metadata.description.fullTypeName ?? "")
      : typeName(metadata) === "Builtin.RawPointer");
  return isPointer ? (address) => address.readPointer() : undefined;
}

// Issue 11 (frida-swift-bridge `abi/existential.ts`: `projectErrorExistential()`):
//   Symptom: the value of an `any Error` that is an `NSError` is wrong or an access violation, as its address is freed.
//   Root cause: a Swift error is in a box, but an `NSError` is the object itself. `swift_getErrorValue()` then writes the object
//     into the memory of its second argument and returns the address of that. The bridge allocates this memory in
//     `projectErrorExistential()` and keeps no reference, so it is freed with the next garbage collection.
//   Workaround: `errorValueAt()` takes the address of the error itself, which holds the same object.
//   Upstream PR: Return the address of the container if the error isn't boxed, or keep `bridgedNSErrorScratch` with the result.
export function errorValueAt(address: NativePointer): { type: Metadata; value: NativePointer } {
  const { type, value } = projectErrorExistential(address);
  const isBoxed = classInfo(address.readPointer())?.className === "__SwiftNativeNSError";
  return { type, value: isBoxed ? value : address };
}

// Issue 12 (frida-swift-bridge `runtime/calling-convention.ts`: `makeSwiftNativeFunction()`, behind `$call()`, `init()` and, for
// a `String` or an array, `writeValue()`; `abi/instance.ts`: `planWrite()`):
//   Symptom: `value.$call("_bridgeToObjectiveC")` and `writeValue()` of a `String` end the app on an iPhone without a jailbreak
//     (`Process.codeSigningPolicy === "required"`). `writeValue()` throws `unsupported metadata kind` for a tuple, e.g. in a
//     `Foundation.UUID`.
//   Root cause: the bridge writes a trampoline at runtime for each function that it calls, also for one whose arguments and
//     result a `NativeFunction` can pass. `planWrite()` has no case for `MetadataKind.Tuple`, unlike `readValue()`.
//   Workaround: `withObjectOf()` and `writeSwiftValue()` call functions of libswiftCore that need no trampoline with a
//     `NativeFunction`. `writeSwiftValue()` writes the elements of a tuple itself.
//   Upstream PR: Call a function with a `NativeFunction` if all of its arguments and its result are in x0 to x7, x0 and x1, and
//     add the tuple to `planWrite()`.
const BRIDGE_ANYTHING_SYMBOL = "$ss27_bridgeAnythingToObjectiveCyyXlxlF";
const STRING_CSTRING_INIT_SYMBOL = "$sSS7cStringSSSPys5UInt8VG_tcfC";
const ALLOCATE_ARRAY_SYMBOL = "$ss27_allocateUninitializedArrayySayxG_BptBwlF";

let bridgeAnythingFn: NativeFunction<NativePointer, [NativePointerValue, NativePointerValue]> | null | undefined;
let stringInitFn: NativeFunction<[UInt64, NativePointer], [NativePointerValue]> | null | undefined;
let allocateArrayFn: NativeFunction<[NativePointer, NativePointer], [number | UInt64, NativePointerValue]> | null | undefined;

let objcRelease: NativeFunction<void, [NativePointerValue]> | undefined;

function releaseObject(object: NativePointer): void {
  objcRelease ??= new NativeFunction(Module.getGlobalExportByName("objc_release"), "void", ["pointer"]);
  objcRelease(object);
}

function findSwiftExport(symbol: string): NativePointer | null {
  return Module.findGlobalExportByName(symbol) ?? Module.findGlobalExportByName(`_${symbol}`);
}

function getBridgeAnythingFn(): NativeFunction<NativePointer, [NativePointerValue, NativePointerValue]> | null {
  if (bridgeAnythingFn !== undefined) return bridgeAnythingFn;
  const sym = findSwiftExport(BRIDGE_ANYTHING_SYMBOL);
  bridgeAnythingFn = sym ? new NativeFunction(sym, "pointer", ["pointer", "pointer"]) : null;
  return bridgeAnythingFn;
}

function getStringInitFn(): NativeFunction<[UInt64, NativePointer], [NativePointerValue]> | null {
  if (stringInitFn !== undefined) return stringInitFn;
  const sym = findSwiftExport(STRING_CSTRING_INIT_SYMBOL);
  stringInitFn = sym ? new NativeFunction(sym, ["uint64", "pointer"], ["pointer"]) : null;
  return stringInitFn;
}

function getAllocateArrayFn(): NativeFunction<[NativePointer, NativePointer], [number | UInt64, NativePointerValue]> | null {
  if (allocateArrayFn !== undefined) return allocateArrayFn;
  const sym = findSwiftExport(ALLOCATE_ARRAY_SYMBOL);
  allocateArrayFn = sym ? new NativeFunction(sym, ["pointer", "pointer"], ["size_t", "pointer"]) : null;
  return allocateArrayFn;
}

// `_bridgeAnythingToObjectiveC()` returns an object that the caller has to release.
function withObjectOf<T>(value: SwiftValueObject, use: (object: NativePointer) => T): T | undefined {
  if (!ObjC.available || !typeBridgesToObjc(value.$type.name)) return undefined;
  try {
    const bridgeFn = getBridgeAnythingFn();
    if (!bridgeFn) return undefined;
    const object = bridgeFn(value.$handle, metadataOf(value.$type).handle);
    if (object.isNull()) return undefined;
    try {
      return use(object);
    } finally {
      releaseObject(object);
    }
  } catch {
    return undefined;
  }
}

function writeSwiftValue(metadata: Metadata, dest: NativePointer, value: SwiftValue): void {
  if (metadata.kind === MetadataKind.Tuple) {
    [...enumerateTupleElements(metadata)].forEach((element, i) => {
      writeSwiftValue(element.type, dest.add(element.offset), (value as SwiftValue[])[i]);
    });
    return;
  }
  if (metadata.kind === MetadataKind.Struct) {
    const name = metadata.description.fullTypeName ?? "";
    if (name === "Swift.String" && typeof value === "string") {
      const initStr = getStringInitFn();
      if (!initStr) throw new Error("Swift.String.init(cString:) not found");
      const utf8 = Memory.allocUtf8String(value);
      const [w0, w1] = initStr(utf8);
      dest.writeU64(w0);
      dest.add(Process.pointerSize).writePointer(w1);
      return;
    }
    if (name === "Swift.Array" && Array.isArray(value)) {
      const allocArr = getAllocateArrayFn();
      if (!allocArr) throw new Error("_allocateUninitializedArray not found");
      const element = new Metadata(metadata.genericArguments.readPointer());
      const stride = element.typeLayout.stride;
      const [storageObj, elementsPtr] = allocArr(value.length, element.handle);
      for (let i = 0; i < value.length; i++) {
        writeSwiftValue(element, elementsPtr.add(i * stride), value[i]);
      }
      dest.writePointer(storageObj);
      return;
    }
    if (value !== null && typeof value === "object" && !(value instanceof NativePointer) && !(value instanceof Int64) && !(value instanceof UInt64)) {
      const fields = value as Record<string, SwiftValue>;
      const descriptors = [...enumerateFields(metadata.description)];
      const instanceFields = [...enumerateInstanceFields(metadata, dest)];
      if (descriptors.length > 0 && descriptors.length === instanceFields.length && descriptors.every((f) => f.name in fields)) {
        for (let i = 0; i < descriptors.length; i++) {
          const fieldType = fieldTypeIn(metadata, descriptors[i]);
          if (!fieldType) throw new Error(`Unresolved field type for ${descriptors[i].name}`);
          writeSwiftValue(fieldType, instanceFields[i].address, fields[descriptors[i].name]);
        }
        return;
      }
    }
  }
  if (metadata.kind === MetadataKind.Enum || metadata.kind === MetadataKind.Optional) {
    let caseName: string;
    let payload: SwiftValue | undefined;
    if (metadata.kind === MetadataKind.Optional && value === null) {
      caseName = "none";
    } else if (typeof value === "string") {
      caseName = value;
    } else if (value !== null && typeof value === "object") {
      const entries = Object.entries(value as Record<string, SwiftValue>);
      if (entries.length !== 1) throw new Error("Invalid enum value");
      [caseName, payload] = entries[0];
    } else {
      throw new Error("Invalid enum value");
    }
    const cases = [...enumerateFields(metadata.description)];
    const tag = cases.findIndex((c) => c.name === caseName);
    if (tag === -1) throw new Error(`Unknown enum case ${caseName}`);
    const field = cases[tag];
    if (field.mangledTypeName !== null) {
      const payloadType = fieldTypeIn(metadata, field);
      if (!payloadType) throw new Error(`Unresolved payload type for case ${caseName}`);
      writeSwiftValue(payloadType, dest, payload as SwiftValue);
    }
    setEnumTag(metadata, dest, tag);
    return;
  }
  writeValue(metadata, dest, value);
}

export function instanceFromJSNoJit(metadata: Metadata, value: SwiftValue): ValueInstance {
  const storage = Memory.alloc(Math.max(metadata.typeLayout.stride, Process.pointerSize));
  writeSwiftValue(metadata, storage, value);
  return ValueInstance.adopt(metadata, storage);
}

// Issue 13 (frida-swift-bridge `abi/instance.ts`: `embedsManagedReference()`, `runtime/interceptor.ts`: `decodeBorrowedValue()`):
//   Symptom: a struct whose fields are only `String`s and primitives, e.g. a `Foundation.URLQueryItem`, arrives as an object of
//     its fields, which has no `$call()`, unlike other structs that aren't plain data.
//   Root cause: `decodeBorrowedValue()` only gives a `SwiftValueObject` if the struct holds a reference that `readValue()` can't
//     copy, and a `String` it can.
//   Workaround: `withReconstructedSwiftStruct()` writes the fields into a new struct.
//   Upstream PR: Add an option to `Swift.Interceptor` to get a `SwiftValueObject` for every struct.
function withReconstructedSwiftStruct<T>(typeName: string, fields: Record<string, unknown>, use: (value: SwiftValueObject) => T): T | undefined {
  try {
    const metadata = resolveType(typeName);
    if (!metadata || metadata.kind !== MetadataKind.Struct) return undefined;
    const instance = instanceFromJSNoJit(metadata, fields as SwiftValue);
    try {
      return use(asSwiftObject(instance));
    } finally {
      instance.dispose();
    }
  } catch {
    return undefined;
  }
}

// The object of Objective-C that a value converts to. Undefined if there is none.
export function withBridgedObject<T>(value: unknown, type: string, use: (object: NativePointer) => T): T | undefined {
  if (isSwiftBridgeObject(value)) return value.$kind === "value" ? withObjectOf(value, use) : undefined;
  if (value === null || typeof value !== "object") return undefined;
  return withReconstructedSwiftStruct(type, value as Record<string, unknown>, (struct) => withObjectOf(struct, use));
}
