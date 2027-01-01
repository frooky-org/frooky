import ObjC from "frida-objc-bridge";
import type { CallResult, SwiftInvocationContext, SwiftObject, SwiftValue, SwiftValueObject } from "frida-swift-bridge";
import Swift, { isSwiftObject } from "frida-swift-bridge";
import type { ClassMetadata, GenericRequirementDescriptor, TypeExpr } from "frida-swift-bridge/abi";
import {
  asSwiftObject,
  buildGenericMetadata,
  conformsToProtocol,
  ContextDescriptor,
  ContextDescriptorKind,
  enumerateClassFields,
  enumerateFields,
  enumerateInstanceFields,
  enumerateTupleElements,
  existentialRepresentation,
  fieldTypeIn,
  findProtocol,
  findType,
  GenericRequirementKind,
  Metadata,
  MetadataKind,
  metadataOf,
  getUnlabelledTupleTypeMetadata,
  parseSwiftSignature,
  parseTypeExpr,
  projectErrorExistential,
  Protocol,
  readGenericRequirementDescriptors,
  readRequirementSignature,
  readValue,
  RelativeDirectPointer,
  RelativeIndirectablePointer,
  resolveType,
  resolveTypeByMangledName,
  setEnumTag,
  shouldPassIndirectly,
  typeName,
  ValueInstance,
  ValueWitnessTable,
  WitnessTable,
  writeValue,
} from "frida-swift-bridge/abi";
import { decodeUtf8, toAscii, utf8EncodeLimited } from "../../shared/bytes";
import { cached, lazy } from "../../shared/cache";
import { D_REGISTERS, S_REGISTERS } from "../../shared/gum/nativeFloatArgs";
import type { FridaFundamentalType } from "../../shared/native/decoders/helpers/nativeFridaType";
import { readNumbers } from "../../shared/native/decoders/helpers/nativeMemory";
import { bridgesToObjc } from "./decoders/helpers/swiftBridging";
import type { MemoryReader } from "./decoders/helpers/swiftMemoryReaders";
import { plainReaderOf, SwiftData, valueAt, valueInOptionalAt } from "./decoders/helpers/swiftMemoryReaders";
import { metadataNamed } from "./decoders/helpers/swiftMetadata";
import { classInfo } from "../objc/decoders/helpers/objcClassInfo";
import { ownFieldsOf } from "../objc/decoders/helpers/objcFields";
import { stringText } from "../objc/decoders/helpers/objcValues";
import { isPreparedByGumGraft } from "../appImports";
import type { SwiftAttachCallbacks, SwiftHookCallbacks } from "./hook/swiftHook";
import type { ImportedCKind } from "../native/decoders/helpers/importedCTypes";
import { decodeImportedCMemory, importedCKindOf } from "../native/decoders/helpers/importedCTypes";
import { genericParamName, genericParamsIn, mentionsGenericSwiftParam, substituteGenericSwiftParams, typeParamCountOf } from "./swiftGenerics";
import type { SwiftMethodSignature } from "./swiftMethodDeclaration";
import { isInout, returnsVoid, withoutInout, withoutOrigin, withoutStatic } from "./swiftMethodDeclaration";
import { parseSwiftType, unwrapOptionalTypeDeclaration, withoutOptionalLayers } from "./swiftTypeNames";

// Numbered workarounds for what only frida-swift-bridge (4.0.0-preview.1) can really solve, as the basis of pull requests.
// Remove each section once upstream has it. Keep each `Issue N` block self-contained (upstream file/function, cause or
// need, and `Upstream PR` where applicable).
// `Gain` is the time with the public functions of the bridge and with the workaround: medians of 7 rounds in a loop, with
// QuickJS, on an iPhone and, in brackets, in the iOS Simulator (iOS 27.3).
// General bugs, which a plain Frida script has too. Everybody profits from their pull requests, so these come first, in this order:
//   - Issue 1: `parsedSignatureAt()` takes the name of a function from its address, and can't parse some names
//   - Issue 2: `resolveObjCType()` fails on metadata-less `__C.*` C enums, option sets, and typed constants
//   - Issue 3: `parseTypeExpr()` and `parseSwiftSignature()` reject private types and misread `sending` closures
//   - Issue 4: `planType()` takes some values of generic functions for the address of one
//   - Issue 5: `projectErrorExistential()` gives an address that is freed for an `NSError`
//   - Issue 6: `enumerateClassFields()` gives wrong offsets if a superclass of Objective-C has grown
//   - Issue 7: `readValue()` gives `null` for typed pointers, closures and Core Foundation objects
//   - Issue 8: `Swift.Interceptor` `decodeBorrowedValue()` omits `MetadataKind.Optional` unwrapping
//   - Issue 9: `readString()` throws for a `String` with a NUL character
// Not bugs, but additions for frooky. The bridge works as designed:
//   - Issue 10: Read a `Swift.Character` as a string and a `CGFloat` as a number, not as their fields
//   - Issue 11: Skip a call before its arguments are decoded
//   - Issue 12: Hook functions with simple values in less time per call
//   - Issue 13: See an `async` call complete on an iPhone without a jailbreak
//   - Issue 14: Call Swift functions and write values on an iPhone without a jailbreak
//   - Issue 15: Get an object with methods for a struct of `String`s
//   - Issue 16: Read only the first elements of a collection
//   - Issue 17: Keep the state of an `async` call until it completes
//   - Issue 18: Check any value for an object of the bridge
//   - Issue 19: Read a weak reference in a field
//   - Issue 20: Hook a method in an extension of a protocol

// Issue 1 (frida-swift-bridge `runtime/interceptor.ts`: `parsedSignatureAt()`):
//   Symptom: `Swift.Interceptor.attach()` throws `Error: could not parse signature: <name>` for the dispatch thunk (`...Tj`)
//     of a class method, a private method and a method with a type of an extension. Some methods of Apple's frameworks
//     have no other symbol than the thunk on a device, e.g. `Foundation.JSONEncoder.encode(_:)`. If the linker has folded
//     several functions into one, it reads the arguments as another function takes them.
//   Root cause: it looks the name up by the address, and `symbolicate()` returns the last one there. `parseSwiftSignature()`
//     rejects the prefix `dispatch thunk of ` and the names of issue 3.
//   Workaround: `attachToMethod()` gives the address the symbol of the method while the bridge attaches, under a module
//     path of its own, as the bridge caches the names of a module by its path. A name that the bridge can't parse gets a
//     symbol that is a single identifier, which the demangler returns as it is.
//   Upstream PR: Add an option `signature` to `attach()` and `attachAsync()`, and strip `dispatch thunk of `.
const DISPATCH_THUNK_SUFFIX = /Tj$/;

export function attachToMethod<T>(address: NativePointer, mangledName: string, attach: () => T): T {
  const symbol = mangledName.replace(DISPATCH_THUNK_SUFFIX, "");
  const name = Swift.demangle(symbol) ?? "";
  const parseableName = withoutOrigin(name);
  return withSymbolAt(address, parseableName === name ? symbol : symbolOf(parseableName), attach);
}

function symbolOf(text: string): string {
  const { length } = utf8EncodeLimited(text, Infinity)[0];
  const prefix = `$s${length}`;
  // The bridge gives the demangler the number of characters as the one of bytes.
  return (prefix + text).padEnd(prefix.length + length);
}

function withSymbolAt<T>(address: NativePointer, name: string, run: () => T): T {
  const process = Process as { findModuleByAddress: (address: NativePointerValue) => Module | null };
  const { findModuleByAddress } = process;
  const target = address.strip();
  const module = {
    path: `${findModuleByAddress(target)?.path}!${target}!${name}`,
    enumerateExports: () => [{ type: "function", name, address: target }],
  } as unknown as Module;
  process.findModuleByAddress = (other) => (target.equals(other) ? module : findModuleByAddress(other));
  try {
    return run();
  } finally {
    process.findModuleByAddress = findModuleByAddress;
  }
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
  | { kind: "importedC"; cKind: ImportedCKind }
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
  const named = metadataNamed(expr.text);
  if (named) return named;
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

// `uint8` -> `Swift.UInt8`
const swiftNumberOf = (cKind: ImportedCKind) => `Swift.${cKind.replace(/^(ui|.)/, (start) => start.toUpperCase())}`;

function planFallbackType(rawType: string): FallbackPlan {
  const inout = isInout(rawType);
  const clean = withoutInout(rawType).trim();
  const wrapped = unwrapOptionalTypeDeclaration(clean);
  const cKind = inout ? undefined : importedCKindOf(wrapped ?? clean);
  // Swift passes it as the Optional of its own number type. The `nil` of an object is a null pointer instead.
  const isOptionalNumber = wrapped !== undefined && cKind !== undefined && cKind !== "object";
  if (cKind && !isOptionalNumber) return { kind: "importedC", cKind };

  const type = isOptionalNumber ? `Swift.Optional<${swiftNumberOf(cKind)}>` : clean;
  const parsed = parseTypeExpr(type);
  const metadata = parsed ? resolveMetadataExpr(parsed) : resolveType(type);
  if (!metadata) throw new Error(`could not resolve type: ${clean}`);
  if (inout) return { kind: "inout", metadata };
  if (metadata.kind !== MetadataKind.Class && metadata.kind !== MetadataKind.ObjCClassWrapper && isPassedByAddress(metadata)) {
    return { kind: "indirect", metadata };
  }
  return { kind: "direct", metadata, scalars: loweredScalarsOf(metadata) };
}

const ARM64_X = ["x0", "x1", "x2", "x3", "x4", "x5", "x6", "x7"];

function readImportedCFromRegs(ctx: Record<string, NativePointer | number>, cKind: ImportedCKind, next: { gp: number; fp: number }): unknown {
  if (cKind === "float" || cKind === "double") {
    if (next.fp >= 8) throw new Error("stack FP arguments are unsupported in __C fallback");
    return ctx[(cKind === "float" ? S_REGISTERS : D_REGISTERS)[next.fp++]];
  }
  if (next.gp >= 8) throw new Error("stack GP arguments are unsupported in __C fallback");
  return decodeImportedCMemory(cKind, Memory.alloc(8).writePointer(ctx[ARM64_X[next.gp++]] as NativePointer));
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
              if (plan.kind === "importedC") return readImportedCFromRegs(regs, plan.cKind, next);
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
            retval = readImportedCFromRegs(regs, retPlan.cKind, next);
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

// Issue 3 (frida-swift-bridge `runtime/type-expr.ts`: `parseTypeExpr()`, `parseSwiftSignature()`):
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

// Issue 4 (frida-swift-bridge `runtime/interceptor.ts`: `planType()`, `runtime/symbolication.ts`: `hasOpaqueLayout()`):
//   Symptom: `Swift.Interceptor` gives wrong arguments and results of generic functions: for a `T` that can only be a class, as in
//     `<T: UIViewController>`, what is at the start of the object, and for an `UnsafeBufferPointer<T>` what is at a random address. If
//     such an argument takes more than one register, each call throws, as the types of the call are then read from the wrong ones.
//   Root cause: it takes each value whose type has a type parameter for one that Swift passes by its address, except for an `Array`, a
//     `Dictionary`, a `Set` and an object. But Swift only does so if the layout of the value depends on the parameter.
//     `planGenericType()` in `runtime/method.ts`, for calls of generic functions, has this rule.
//   Workaround: The bridge gets a signature with numbers in these registers (see issue 1). frooky makes the value of them, as only
//     the call says which type it has.
//   Upstream PR: Use the rule of `planGenericType()` in `planType()`, also for the parameters that the type of the function has.
export class PassedValue {
  private readonly address = Memory.alloc(MAX_DIRECT_SIZE + Process.pointerSize);

  constructor(scalars: readonly FallbackScalar[], raw: unknown) {
    const numbers = (scalars.length === 1 ? [raw] : raw) as number[];
    scalars.forEach(({ offset, cls }, i) => {
      const at = this.address.add(offset);
      if (cls === "int") at.writeU64(numbers[i]);
      else if (cls === "double") at.writeDouble(numbers[i]);
      else at.writeFloat(numbers[i]);
    });
  }

  // Of an unknown type, it is the first word, which mostly is an address.
  read(type: Metadata | undefined): unknown {
    return type ? valueAt(type, this.address) : this.address.readPointer();
  }
}

// Where the generic context is in the descriptor of a class, and of a struct or an enum, the parameters in it, and the witnesses in
// the pattern for the metadata: https://github.com/swiftlang/swift/blob/main/include/swift/ABI/Metadata.h
const GENERIC_CONTEXT_OF_CLASS = 0x34;
const GENERIC_CONTEXT_OF_VALUE = 0x24;
const GENERIC_PARAMS_OFFSET = 8;
const PATTERN_WITNESSES_OFFSET = 0xc;

// The witnesses in the pattern are complete if they are the same for every type argument.
function hasFixedLayout(type: ContextDescriptor): boolean {
  const pattern = RelativeDirectPointer.resolve(type.handle.add(GENERIC_CONTEXT_OF_VALUE - RelativeDirectPointer.sizeOf));
  const witnesses = pattern && RelativeIndirectablePointer.resolve(pattern.add(PATTERN_WITNESSES_OFFSET));
  return witnesses !== null && !new ValueWitnessTable(witnesses, NULL).isIncomplete;
}

const isClassRequirement = ({ kind, isObjCProtocol, protocol }: GenericRequirementDescriptor): boolean =>
  kind === GenericRequirementKind.Layout ||
  kind === GenericRequirementKind.BaseClass ||
  isObjCProtocol ||
  (protocol !== null && new Protocol(protocol).isClassOnly);

// The type parameters that can only be a class, e.g. the `A` of `Unmanaged<A>`.
const classParamsOf = (requirements: GenericRequirementDescriptor[]): string[] =>
  requirements.filter(isClassRequirement).flatMap(({ param }) => {
    const mangledName = String.fromCharCode(...new Uint8Array(param.address.readByteArray(param.length)!));
    return Swift.demangle(`$s${mangledName}D`) ?? [];
  });

function requirementsOf(type: ContextDescriptor): GenericRequirementDescriptor[] {
  const context = type.handle.add(type.kind === ContextDescriptorKind.Class ? GENERIC_CONTEXT_OF_CLASS : GENERIC_CONTEXT_OF_VALUE);
  const [paramCount, requirementCount] = [context.readU16(), context.add(2).readU16()];
  return readGenericRequirementDescriptors(context.add(GENERIC_PARAMS_OFFSET + Math.ceil(paramCount / 4) * 4), requirementCount);
}

const isClassBound = cached((bound) => {
  if (/^(?:Swift\.)?AnyObject$|^__C\./.test(bound)) return true;
  const protocol = findProtocol(bound);
  return protocol ? new Protocol(protocol).isClassOnly : findType(bound.replace(/<.*/, ""))?.kind === ContextDescriptorKind.Class;
});

// The type or the protocol of a method, and the type parameters in its symbol that can only be a class, with their associated types.
function contextOf(demangledName: string): { name: string; classParams: string[] } {
  const signature = parsedByBridge(demangledName, parseSwiftSignature);
  if (signature?.kind !== "function") return { name: "", classParams: [] };
  const ofExtension = signature.contextConstraints.flatMap((constraint) => {
    const [subject, bounds] = constraint.split(": ");
    return (bounds?.split(" & ") ?? []).map((protocol) => ({ subject, protocol }));
  });
  const constraints = [...signature.conformanceRequirements, ...ofExtension].filter(({ protocol }) => isClassBound(protocol));
  return { name: withoutStatic(signature.context), classParams: constraints.map(({ subject }) => subject) };
}

// One of them fulfills most constraints, e.g. `Hashable`, or `Error` and `View`.
const ANY_ARGUMENTS = ["Swift.Int", "Swift.Never"];
const ANY_CLASS = "__C.NSObject";

function withAnyArguments(type: string, classParams: readonly string[]): Metadata | undefined {
  const params = genericParamsIn(type);
  for (let choice = 0; choice < 2 ** params.length; choice++) {
    const args = params.map((param, i): [string, string] => [param, classParams.includes(param) ? ANY_CLASS : ANY_ARGUMENTS[(choice >> i) & 1]]);
    const metadata = resolveSwiftType(substituteGenericSwiftParams(type, new Map(args)));
    if (metadata) return metadata;
  }
  return undefined;
}

// Of a value whose type has a type parameter. Undefined for one that Swift passes by its address.
function passedScalarsOf(type: string, classParams: readonly string[]): FallbackScalar[] | undefined {
  const parsed = isInout(type) || !mentionsGenericSwiftParam(type) ? null : parseSwiftType(type);
  if (!parsed) return undefined;
  const value = withoutOptionalLayers(parsed);
  if (classParams.includes(value.text)) return [{ offset: 0, size: Process.pointerSize, cls: "int" }];
  const descriptor = value.kind === "nominal" ? findType(value.name) : null;
  if (!descriptor?.isGeneric || descriptor.kind === ContextDescriptorKind.Class || !hasFixedLayout(descriptor)) return undefined;
  const metadata = withAnyArguments(type, classParams);
  return metadata && !isPassedByAddress(metadata) ? loweredScalarsOf(metadata) : undefined;
}

function numbersIn(scalars: readonly FallbackScalar[]): string {
  const types = scalars.map(({ cls, size }) => (cls === "int" ? `Swift.UInt${size * 8}` : cls === "double" ? "Swift.Double" : "Swift.Float"));
  return types.length === 1 ? types[0] : `(${types.join(", ")})`;
}

type Attachable = { signature: SwiftMethodSignature; callbacks: SwiftHookCallbacks };

function withPassedValues({ signature, callbacks }: Attachable, classParams: readonly string[]): Attachable {
  const argScalars = signature.argTypeNames.map((type) => passedScalarsOf(type, classParams));
  const resultScalars = passedScalarsOf(signature.retTypeName, classParams);
  if (!resultScalars && !argScalars.some(Boolean)) return { signature, callbacks };
  const { onEnter, onLeave } = callbacks;
  return {
    signature: {
      ...signature,
      argTypeNames: signature.argTypeNames.map((type, i) => (argScalars[i] ? numbersIn(argScalars[i]) : type)),
      retTypeName: resultScalars ? numbersIn(resultScalars) : signature.retTypeName,
    },
    callbacks: {
      ...(onEnter && {
        onEnter(args) {
          const values = args.map((arg, i) => (argScalars[i] ? new PassedValue(argScalars[i], arg) : arg));
          onEnter.call(this, values);
        },
      }),
      ...(onLeave && {
        onLeave(result, thrown) {
          const isPassed = resultScalars !== undefined && !thrown && result !== UNOBSERVABLE_RESULT;
          onLeave.call(this, isPassed ? new PassedValue(resultScalars, result) : result, thrown);
        },
      }),
    },
  };
}

const typesOf = ({ argTypeNames, retTypeName }: SwiftMethodSignature): string[] => [...argTypeNames, retTypeName];

// The symbol of a method with other types. Searched from the end, as the names before a type can have the same letters.
function withTypesOf(other: SwiftMethodSignature, signature: SwiftMethodSignature, demangledName: string): string {
  const otherTypes = typesOf(other);
  let name = demangledName;
  let end = name.length;
  for (const [i, type] of [...typesOf(signature).entries()].reverse()) {
    const start = name.lastIndexOf(type, end - type.length);
    if (start === -1) continue;
    name = name.slice(0, start) + otherTypes[i] + name.slice(start + type.length);
    end = start;
  }
  return name;
}

// `attach` gets the signature and the callbacks for the bridge.
export function attachToGenericMethod(
  address: NativePointer,
  mangledName: string,
  signature: SwiftMethodSignature,
  callbacks: SwiftHookCallbacks,
  attach: (signature: SwiftMethodSignature, callbacks: SwiftHookCallbacks) => InvocationListener,
): InvocationListener {
  const name = withoutOrigin(Swift.demangle(mangledName.replace(DISPATCH_THUNK_SUFFIX, "")) ?? "");
  const context = contextOf(name);
  const type = findType(context.name);
  const classParams = [...context.classParams, ...(type?.isGeneric ? classParamsOf(requirementsOf(type)) : [])];
  const passed = withPassedValues({ signature, callbacks }, classParams);
  const attachPassed = () => attach(passed.signature, passed.callbacks);
  if (passed.signature === signature) return attachToMethod(address, mangledName, attachPassed);
  return withSymbolAt(address, symbolOf(withTypesOf(passed.signature, signature, name)), attachPassed);
}

// Issue 5 (frida-swift-bridge `abi/existential.ts`: `projectErrorExistential()`):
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

// Issue 6 (frida-swift-bridge `abi/class-metadata.ts`: `enumerateClassFields()`, also behind `readObject()`):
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

// Issue 7 (frida-swift-bridge `abi/instance.ts`: `readValue()`, also behind `Swift.Interceptor`):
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

// Issue 8 (frida-swift-bridge `runtime/interceptor.ts`: `decodeBorrowedValue()`):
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
  if (typeof raw !== "object") return raw === "none" && unwrapOptionalTypeDeclaration(declaredType) !== undefined ? null : raw;
  if (raw instanceof Int64 || raw instanceof SwiftData || raw instanceof SwiftArray || raw instanceof SwiftHashTable) return raw;
  if (isSwiftBridgeObject(raw) && raw.$kind === "value" && raw.$type.name.startsWith("Swift.Optional<")) {
    const inner = unwrapOptionalTypeDeclaration(declaredType) ?? unwrapOptionalTypeDeclaration(raw.$type.name) ?? "";
    return unwrapInterceptorValue(valueInOptionalAt(metadataOf(raw.$type), raw.$handle), inner);
  }
  const innerType = unwrapOptionalTypeDeclaration(declaredType);
  if (innerType === undefined) return raw;
  if (!isSwiftBridgeObject(raw) && !(raw instanceof NativePointer) && !Array.isArray(raw)) {
    const entries = Object.entries(raw as Record<string, unknown>);
    if (entries.length === 1 && entries[0][0] === "some") {
      return unwrapInterceptorValue(entries[0][1], innerType);
    }
  }
  return raw;
}

// Issue 9 (frida-swift-bridge `abi/string.ts`: `readString()`):
//   Symptom: a `String` with a NUL character, e.g. one that an app makes of a C buffer, throws `can't decode byte 0x00 in
//     position 1`, and `Swift.Interceptor` loses the call. If the `String` is an `NSString`, its text ends at the NUL.
//   Root cause: `readUtf8String(count)` rejects a NUL character, and `-UTF8String` returns a C string.
//   Workaround: `readSwiftString()` is the function of the bridge, but decodes the bytes itself if Frida rejects them, and gets
//     the whole text of an `NSString`. A `String` in a value that only the bridge can read still throws.
//   Upstream PR: Decode `readByteArray(count)` in both cases, for an `NSString` that of `-dataUsingEncoding:`.
const STRING_FLAGS = { isSmall: 0x20, isNSString: 0x40, smallLength: 0x0f, isTailAllocated: 0x10 };
const STRING_ADDRESS_MASK = ptr("0x0fffffffffffffff");

export function readSwiftString(address: NativePointer): string {
  const flags = address.add(15).readU8();
  if (flags & STRING_FLAGS.isSmall) return utf8TextAt(address, flags & STRING_FLAGS.smallLength);
  const storage = address.add(8).readPointer().and(STRING_ADDRESS_MASK);
  if (flags & STRING_FLAGS.isNSString) return stringText(storage);
  const isTailAllocated = address.add(7).readU8() & STRING_FLAGS.isTailAllocated;
  return utf8TextAt(isTailAllocated ? storage.add(32) : storage.add(24).readPointer(), address.readU32());
}

function utf8TextAt(start: NativePointer, length: number): string {
  try {
    return start.readUtf8String(length)!;
  } catch {
    const bytes = new Uint8Array(start.readByteArray(length)!);
    return decodeUtf8(bytes) ?? toAscii(bytes);
  }
}

// Issue 10, no bug (frida-swift-bridge `abi/instance.ts`: `PRIMITIVE_READERS` / `PRIMITIVE_WRITERS` / `PRIMITIVE_VALIDATORS`):
//   Need: a `Swift.Character` as a JS string and a `CGFloat` as a number.
//   Today: `readValue()`, `$fields` and `$container()` give the fields of every struct that isn't in `PRIMITIVE_READERS`. These
//     two are structs with one field, so they arrive as `{ _str: "A" }` and `{ native: 1.5 }`.
//   Workaround: `unwrapSwiftCharacter()` and `unwrapCGFloat()` take the value out of the field.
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

// Issue 11, no bug (frida-swift-bridge `runtime/interceptor.ts`: `attach()` and `attachAsync()`):
//   Need: skip a call that a hook's `callerFilter` drops before its arguments are decoded.
//   Today: the bridge's own `onEnter` locates the generics and `self` and decodes all arguments (`materializeArgs()`) before
//     it calls `callbacks.onEnter`, the first place where a hook can see the return address. It has no option to skip a call.
//   Workaround: While the bridge attaches, the global `Interceptor` is one whose `attach()` wraps the bridge's listener, so
//     that a dropped call never reaches it. `Interceptor.attach` itself is read-only.
//   Gain, for a dropped call of a function with a `String`: 24.8 us -> 0.2 us, 131x (32.0 us -> 0.4 us, 84x).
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

// Issue 12, no bug (frida-swift-bridge `runtime/interceptor.ts`: `materializeArgs()`, `materializeReturn()`, `exposeSelf()`):
//   Need: less time per call for functions that apps call often and that only take and return simple values, e.g. an `Int`.
//   Today: the bridge reads any value in the same way, in each call: it goes through the metadata of every
//     type (`valueWitnesses`, `loweredScalars()`, allocator, scratch memory) and defines `self` and `typeArguments` as new
//     properties of the invocation context.
//   Workaround: Functions that only take and return values `plainReaderOf()` knows, in registers, get a listener of
//     frooky's own. The bridge still reads all others.
//   Gain, for a call of a function that takes and returns
//     an `Int`: 34.0 us -> 1.6 us, 22x (44.8 us -> 2.4 us, 19x)
//     a `String`: 49.2 us -> 2.5 us, 20x (62.7 us -> 3.6 us, 17x)
//     a `Data`: 53.9 us -> 4.1 us, 13x (67.9 us -> 5.7 us, 12x)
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
  const isBridged = payload.kind === MetadataKind.Struct && !payload.valueWitnesses.isPOD && bridgesToObjc(payload);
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
  if (Process.arch !== "arm64" || signature.isAsync || signature.thrownTypeName) return undefined;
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

// Issue 13, no bug (frida-swift-bridge `runtime/interceptor.ts`: `attachAsync()`, `getCompletionTrampoline()`):
//   Need: `onComplete` on an iPhone without a jailbreak (`Process.codeSigningPolicy === "required"`).
//   Today: the bridge replaces the address where the caller continues (`ResumeParent` of the call's async context) by a
//     trampoline that it writes at runtime with `Memory.patchCode()`. iOS ends an app without a jailbreak that runs new code.
//   Workaround: Put the address of the caller's continuation back before the function runs, and attach to the continuation,
//     which gum-graft prepared like every function of the app. Its listener passes the registers to the callback that the
//     bridge's trampoline would call, so the bridge still decodes the result.
//   Upstream PR: Attach to `ResumeParent` in `armCompletion()` if code signing is required.
// `onLeave` gets it instead of the return value if frooky can't see the call complete.
export const UNOBSERVABLE_RESULT = Symbol("unobservable result");

type AsyncCompletion = (this: { returnAddress: NativePointer }, asyncContext: NativePointer, registers: NativePointer) => unknown;

const RESUME_PARENT_OFFSET = 8;
// The registers as the bridge's trampoline saves them: x0 to x7, d0 to d7, x20.
const SAVED_D_OFFSET = 0x40;
const SAVED_X20_OFFSET = 0x80;
const SAVED_REGISTERS_SIZE = 0x90;

let completeAsyncCall: AsyncCompletion | undefined;
const savedRegisters = Memory.alloc(SAVED_REGISTERS_SIZE);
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

// Issue 14, no bug (frida-swift-bridge `runtime/calling-convention.ts`: `makeSwiftNativeFunction()`, behind `$call()`, `init()`
// and, for a `String` or an array, `writeValue()`; `abi/instance.ts`: `planWrite()`):
//   Need: `value.$call("_bridgeToObjectiveC")` and `writeValue()` of a `String` on an iPhone without a jailbreak
//     (`Process.codeSigningPolicy === "required"`), and `writeValue()` of a tuple, e.g. in a `Foundation.UUID`.
//   Today: the bridge writes a trampoline at runtime for each function that it calls, also for one whose arguments and result
//     a `NativeFunction` can pass. iOS ends an app without a jailbreak that runs new code. `planWrite()` doesn't support
//     `MetadataKind.Tuple` and says so (`unsupported metadata kind`).
//   Workaround: `withObjectOf()` and `writeSwiftValue()` call functions of libswiftCore that need no trampoline with a
//     `NativeFunction`. `writeSwiftValue()` writes the elements of a tuple itself.
//   Upstream PR: Call a function with a `NativeFunction` if all of its arguments and its result are in x0 to x7, x0 and x1, and
//     add the tuple to `planWrite()`.
const BRIDGE_ANYTHING_SYMBOL = "$ss27_bridgeAnythingToObjectiveCyyXlxlF";
const STRING_CSTRING_INIT_SYMBOL = "$sSS7cStringSSSPys5UInt8VG_tcfC";
const ALLOCATE_ARRAY_SYMBOL = "$ss27_allocateUninitializedArrayySayxG_BptBwlF";

function findSwiftExport(symbol: string): NativePointer | null {
  return Module.findGlobalExportByName(symbol) ?? Module.findGlobalExportByName(`_${symbol}`);
}

const objcRelease = new NativeFunction(Module.getGlobalExportByName("objc_release"), "void", ["pointer"]);

const bridgeAnything = lazy(() => {
  const symbol = findSwiftExport(BRIDGE_ANYTHING_SYMBOL);
  return symbol && new NativeFunction(symbol, "pointer", ["pointer", "pointer"]);
});

const initString = lazy(() => {
  const symbol = findSwiftExport(STRING_CSTRING_INIT_SYMBOL);
  return symbol && new NativeFunction(symbol, ["uint64", "pointer"], ["pointer"]);
});

const allocateArray = lazy(() => {
  const symbol = findSwiftExport(ALLOCATE_ARRAY_SYMBOL);
  return symbol && new NativeFunction(symbol, ["pointer", "pointer"], ["size_t", "pointer"]);
});

// `_bridgeAnythingToObjectiveC()` returns an object that the caller has to release.
function withObjectOf<T>(value: SwiftValueObject, use: (object: NativePointer) => T): T | undefined {
  try {
    const type = metadataOf(value.$type);
    const bridge = bridgeAnything();
    if (!ObjC.available || !bridge || !bridgesToObjc(type)) return undefined;
    const object = bridge(value.$handle, type.handle);
    if (object.isNull()) return undefined;
    try {
      return use(object);
    } finally {
      objcRelease(object);
    }
  } catch {
    return undefined;
  }
}

// Where a function gets or returns a value: in registers, or at the address in one.
type RegisterPart = { index: number; offset: number; size: number; cls: "int" | "float" | "double" };
export type ValuePlace = { kind: "registers"; registers: RegisterPart[] } | { kind: "address"; register: string };

// The places of the arguments of a function, up to the first one that isn't in registers or has an unknown type.
export function placesOfValues(types: readonly string[]): ValuePlace[] {
  const places: ValuePlace[] = [];
  let gp = 0;
  let fp = 0;
  const part = ({ offset, size, cls }: FallbackScalar): RegisterPart => ({ index: cls === "int" ? gp++ : fp++, offset, size, cls });
  for (const type of types) {
    let plan: FallbackPlan;
    try {
      plan = planFallbackType(type);
    } catch {
      return places;
    }
    let place: ValuePlace;
    if (plan.kind === "inout" || plan.kind === "indirect") place = { kind: "address", register: `x${gp++}` };
    else if (plan.kind === "direct") place = { kind: "registers", registers: plan.scalars.map(part) };
    else {
      const { cKind } = plan;
      place = { kind: "registers", registers: [part({ offset: 0, size: 8, cls: cKind === "float" || cKind === "double" ? cKind : "int" })] };
    }
    if (gp > ARM64_X.length || fp > D_REGISTERS.length) return places;
    places.push(place);
  }
  return places;
}

const STRING_LITERAL_INIT_SYMBOL = "$sSS21_builtinStringLiteral17utf8CodeUnitCount7isASCIISSBp_BwBi1_tcfC";

const initStringLiteral = lazy(() => {
  const symbol = findSwiftExport(STRING_LITERAL_INIT_SYMBOL);
  if (!symbol) throw new Error("this version of Swift has no String.init(_builtinStringLiteral:)");
  return new NativeFunction(symbol, ["pointer", "pointer"], ["pointer", "pointer", "int"]);
});
const malloc = lazy(() => new NativeFunction(Module.getGlobalExportByName("malloc"), "pointer", ["size_t"]));
const bridgeObjectRelease = lazy(() => new NativeFunction(Module.getGlobalExportByName("swift_bridgeObjectRelease"), "void", ["pointer"]));

// The two words of a String that is a literal: Swift neither counts references to it nor frees it, so it doesn't matter
// whether a function takes over its arguments. The app can keep it for longer than frooky runs, so its text stays in memory.
export function immortalString(text: string): ArrayBuffer {
  const initialize = initStringLiteral();
  const [bytes] = utf8EncodeLimited(text, Infinity);
  const utf8 = malloc()(bytes.length + 1);
  utf8.writeByteArray(Array.from(bytes));
  utf8.add(bytes.length).writeU8(0);
  const isAscii = bytes.every((byte) => byte < 0x80);
  const words = Memory.alloc(2 * Process.pointerSize);
  initialize(utf8, ptr(bytes.length), isAscii ? 1 : 0).forEach((word, i) => words.add(i * Process.pointerSize).writePointer(word));
  return words.readByteArray(2 * Process.pointerSize)!;
}

// Of a String: `swift_bridgeObjectRelease()` ignores `nil`, and texts that are in the String itself or literals.
export const releaseBridgeObject = (object: NativePointer): void => bridgeObjectRelease()(object);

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
      const initialize = initString();
      if (!initialize) throw new Error("Swift.String.init(cString:) not found");
      const utf8 = Memory.allocUtf8String(value);
      const [w0, w1] = initialize(utf8);
      dest.writeU64(w0);
      dest.add(Process.pointerSize).writePointer(w1);
      return;
    }
    if (name === "Swift.Array" && Array.isArray(value)) {
      const allocate = allocateArray();
      if (!allocate) throw new Error("_allocateUninitializedArray not found");
      const element = new Metadata(metadata.genericArguments.readPointer());
      const stride = element.typeLayout.stride;
      const [storageObj, elementsPtr] = allocate(value.length, element.handle);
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

// Issue 15, no bug (frida-swift-bridge `abi/instance.ts`: `embedsManagedReference()`, `runtime/interceptor.ts`:
// `decodeBorrowedValue()`):
//   Need: a `SwiftValueObject` for a struct whose fields are only `String`s and primitives, e.g. a `Foundation.URLQueryItem`, to
//     convert it to its object of Objective-C.
//   Today: `decodeBorrowedValue()` gives a copy of the fields of every struct that `readValue()` can copy completely, and only
//     the others as a `SwiftValueObject`.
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

// Issue 16, no bug (frida-swift-bridge `abi/container.ts`: `decodeBridgedContainer()`, behind `$container()`):
//   Need: the first `maxItems` elements of an array, a set or a dictionary, e.g. of a buffer of a million bytes, without
//     letting the thread of the app wait for the others.
//   Today: `$container()` reads all elements before it returns.
//   Workaround: `SwiftArray` and `SwiftHashTable` read the elements on demand, from the same memory as the bridge does.
//   Gain, for the first 50 elements of
//     10 `String`s: 103 us -> 7.7 us, 13x (128 us -> 9.9 us, 13x)
//     16 bytes: 140 us -> 6.0 us, 23x (187 us -> 8.2 us, 23x)
//     1,000 bytes: 7.7 ms -> 15.5 us, 500x (10.5 ms -> 21.4 us, 491x)
//     100,000 bytes: 799 ms -> 16.6 us, 48,000x (1,045 ms -> 21.4 us, 49,000x)
//   Upstream PR: Add an option for the number of elements to `$container()`, and return how many there are.
// The other bits of the word of a collection are flags.
const STORAGE_MASK = ptr("0x0ffffffffffffff8");
const IS_OBJC_BIT = ptr("0x4000000000000000");
const ARRAY_COUNT_OFFSET = 0x10;
const ARRAY_FIRST_ELEMENT_OFFSET = 0x20;

export type ElementLayout = { type: string; alignment: number; stride: number; read: MemoryReader };

// The elements of a `Swift.Array`, read on demand.
export class SwiftArray {
  // The `NSArray` behind an array that Objective-C code made.
  readonly objcArray?: NativePointer;
  readonly count: number = 0;
  private readonly storage: NativePointer;

  constructor(
    address: NativePointer,
    private readonly element: ElementLayout,
  ) {
    const word = address.readPointer();
    this.storage = word.and(STORAGE_MASK);
    if (word.and(IS_OBJC_BIT).isNull()) this.count = this.storage.add(ARRAY_COUNT_OFFSET).readS64().toNumber();
    else this.objcArray = this.storage;
  }

  get elementType(): string {
    return this.element.type;
  }

  private get first(): NativePointer {
    const { alignment } = this.element;
    return this.storage.add(Math.ceil(ARRAY_FIRST_ELEMENT_OFFSET / alignment) * alignment);
  }

  // Of an array of `UInt8`, which is never an `NSArray`.
  bytes(maxLength: number): [bytes: Uint8Array, truncated: boolean] {
    const bytes = this.count > 0 ? this.first.readByteArray(Math.min(this.count, maxLength)) : null;
    return [bytes === null ? new Uint8Array(0) : new Uint8Array(bytes), this.count > maxLength];
  }

  // Of an array of numbers, which is never an `NSArray` either.
  numbers(type: FridaFundamentalType, maxItems: number): [numbers: unknown[], truncated: boolean] {
    return [readNumbers(this.first, Math.min(this.count, maxItems), type), this.count > maxItems];
  }

  elements(maxItems: number): unknown[] {
    const { stride, read } = this.element;
    const { first } = this;
    const elements: unknown[] = [];
    for (let i = 0; i < Math.min(this.count, maxItems); i++) elements.push(read(first.add(i * stride)));
    return elements;
  }
}

const HASH_TABLE_COUNT_OFFSET = 0x10;
const HASH_TABLE_SCALE_OFFSET = 0x20;
const HASH_TABLE_KEYS_OFFSET = 0x30;
const HASH_TABLE_VALUES_OFFSET = 0x38;

// The elements of a `Swift.Set` or the entries of a `Swift.Dictionary`, read on demand, in the order of Swift:
// https://github.com/swiftlang/swift/blob/main/stdlib/public/core/HashTable.swift
export class SwiftHashTable {
  // The `NSSet` or `NSDictionary` behind a collection that Objective-C code made.
  readonly objcCollection?: NativePointer;
  readonly count: number = 0;
  private readonly storage: NativePointer;

  constructor(
    address: NativePointer,
    private readonly key: ElementLayout,
    private readonly value?: ElementLayout,
  ) {
    const word = address.readPointer();
    this.storage = word.and(STORAGE_MASK);
    if (word.and(IS_OBJC_BIT).isNull()) this.count = this.storage.add(HASH_TABLE_COUNT_OFFSET).readS64().toNumber();
    else this.objcCollection = this.storage;
  }

  get keyType(): string {
    return this.key.type;
  }

  // Undefined for a set.
  get valueType(): string | undefined {
    return this.value?.type;
  }

  entries(maxItems: number): [key: unknown, value: unknown][] {
    const { storage, key, value } = this;
    const limit = Math.min(this.count, maxItems);
    const entries: [unknown, unknown][] = [];
    if (limit === 0) return entries;
    const keys = storage.add(HASH_TABLE_KEYS_OFFSET).readPointer();
    const values = value && storage.add(HASH_TABLE_VALUES_OFFSET).readPointer();
    // One bit for each bucket, behind the pointers.
    const bitmap = storage.add(value ? 0x40 : 0x38);
    const bucketCount = 2 ** storage.add(HASH_TABLE_SCALE_OFFSET).readS8();
    for (let first = 0; first < bucketCount && entries.length < limit; first += 32) {
      const bits = bitmap.add(first / 8).readU32();
      for (let bit = 0; bit < 32 && entries.length < limit; bit++) {
        if (((bits >>> bit) & 1) === 0) continue;
        const bucket = first + bit;
        entries.push([key.read(keys.add(bucket * key.stride)), value && value.read(values!.add(bucket * value.stride))]);
      }
    }
    return entries;
  }
}

// Issue 17, no bug (frida-swift-bridge `runtime/interceptor.ts`: `attachAsync()`):
//   Need: what `onEnter` has read of a call when it completes, as with `onEnter` and `onLeave` of `attach()`.
//   Today: `onComplete` gets a new `this`, as it can run on another thread.
//   Workaround: `attachAsyncWithOneContext()` keeps the state under the async context of the call, which `onEnter` gets as an
//     argument and `onComplete` finds in x22.
//   Upstream PR: Pass the `this` of `onEnter` on to `onComplete`.
export function attachAsyncWithOneContext(
  address: NativePointer,
  callbacks: SwiftAttachCallbacks,
  arm?: (asyncContext: NativePointer, isRecorded: boolean, onUnobservable: () => void) => void,
): InvocationListener {
  const pendingByAsyncCtx = new Map<string, Record<string, unknown>>();
  return Swift.Interceptor.attachAsync(address, {
    onEnter: callbacks.onEnter
      ? function (this: SwiftInvocationContext, args: unknown[], asyncCtx: NativePointer) {
          const source = this as SwiftInvocationContext & { generics?: readonly { handle: NativePointer }[] };
          const state: Record<string, unknown> = {
            context: this.context,
            returnAddress: this.returnAddress,
            threadId: this.threadId,
            generics: source.generics,
          };
          Object.defineProperty(state, "typeArguments", {
            configurable: true,
            get: () => source.typeArguments,
          });
          callbacks.onEnter!.call(state as unknown as InvocationContext, args);
          if (callbacks.onLeave && state.hookCalls !== undefined) {
            pendingByAsyncCtx.set(asyncCtx.toString(), state);
          }
          arm?.(asyncCtx, state.hookCalls !== undefined, () => {
            pendingByAsyncCtx.delete(asyncCtx.toString());
            callbacks.onLeave?.call(state as unknown as InvocationContext, UNOBSERVABLE_RESULT);
          });
        }
      : undefined,
    onComplete: callbacks.onLeave
      ? function (retval: unknown, error?: unknown) {
          const asyncCtx = ((this.context as unknown as Record<string, NativePointer>).x22 ?? NULL).toString();
          const state = pendingByAsyncCtx.get(asyncCtx);
          if (!state) return;
          pendingByAsyncCtx.delete(asyncCtx);
          state.context = this.context;
          callbacks.onLeave!.call(state as unknown as InvocationContext, retval, error);
        }
      : undefined,
  });
}

// Issue 18, no bug (frida-swift-bridge `runtime/method.ts`: `isSwiftObject()`):
//   Need: check a value that a callback of a hook gets, whose type is `unknown`.
//   Today: the type of the parameter is `CallResult`, as the function is meant for the result of a call.
//   Workaround: `isSwiftBridgeObject()` casts the value.
//   Upstream PR: Take `unknown`.
export function isSwiftBridgeObject(value: unknown): value is SwiftObject {
  return isSwiftObject(value as CallResult);
}

// Issue 19, no bug (frida-swift-bridge `abi/instance.ts`: `readField()`):
//   Need: the object of a weak reference in one field, which isn't the address of its object.
//   Today: `readField()` reads it, but `/abi` doesn't export it, only `readObject()`, which reads all fields of an object.
//   Workaround: `weakValueAt()` does the same with functions of the Swift runtime.
//   Upstream PR: Export `readField()`.
const loadWeak = lazy(() => new NativeFunction(Module.getGlobalExportByName("swift_unknownObjectWeakLoadStrong"), "pointer", ["pointer"]));
const releaseUnknownObject = lazy(() => new NativeFunction(Module.getGlobalExportByName("swift_unknownObjectRelease"), "void", ["pointer"]));

export function weakValueAt(type: Metadata, address: NativePointer): unknown {
  const object = loadWeak()(address);
  try {
    return readValue(type, Memory.alloc(type.typeLayout.stride).writePointer(object));
  } finally {
    releaseUnknownObject()(object);
  }
}

// Issue 20, no bug (frida-swift-bridge `runtime/interceptor.ts`: `callShape()`, `genericEnvironment()`):
//   Need: hook a method in an extension of a protocol, e.g. `HashFunction.hash(data:)`, whose code runs for every type that implements it.
//   Today: `Swift.Interceptor.attach()` throws `Error: could not resolve type: A1`. The bridge knows the type parameters of a generic type
//     and of the method, but not the first one here, which the demangler calls `A`: the type that implements the protocol. Swift passes it
//     behind the arguments, before those of the method. It doesn't pass its associated types, e.g. `A.Digest`.
//   Workaround: The bridge gets the signature of a function that takes the same values, with `A` as a type parameter of its own (see issue
//     1). It reads an associated type as an address, and frooky the value there, as only the call says which type it is.
//   Upstream PR: Add the type parameter of a protocol in `genericEnvironment()`, and resolve associated types in `planMetadata()`.
export type ProtocolCode = {
  protocol: ContextDescriptor;
  // Has the type that implements the protocol.
  typeRegister: string;
  // Whether `self` is an object, and not the address of a value.
  isClassOnly: boolean;
  // Of the method itself.
  typeParamCount: number;
  // The parameters that can only be a class, see issue 4.
  classParams: string[];
};

const SELF = "A";

export function protocolCodeOf(descriptor: NativePointer, declared: SwiftMethodSignature, demangledName: string): ProtocolCode {
  const protocol = new ContextDescriptor(descriptor);
  const classParams = [...contextOf(demangledName).classParams, ...classParamsOf(readRequirementSignature(protocol))];
  const { signature } = withPassedValues({ signature: declared, callbacks: {} }, classParams);
  const isResultFirst = signature.isAsync === true && !returnsVoid(signature) && passesByAddress(signature.retTypeName);
  const index = signature.argTypeNames.reduce((count, type) => count + generalRegistersOf(type), isResultFirst ? 1 : 0);
  if (index >= ARM64_X.length) throw new Error("it takes so many arguments that the type of the protocol is on the stack");
  const { isClassOnly } = new Protocol(protocol);
  return { protocol, typeRegister: ARM64_X[index], isClassOnly, typeParamCount: typeParamCountOf(demangledName), classParams };
}

function passesByAddress(type: string): boolean {
  const metadata = resolveSwiftType(type);
  return metadata ? isPassedByAddress(metadata) : mentionsGenericSwiftParam(type);
}

function generalRegistersOf(type: string): number {
  if (isInout(type)) return 1;
  const metadata = resolveSwiftType(type);
  if (metadata) return isPassedByAddress(metadata) ? 1 : loweredScalarsOf(metadata).filter(({ cls }) => cls === "int").length;
  // A closure is its function and its context. All others are an address, e.g. of a value whose type is a parameter.
  return parseSwiftType(type)?.kind === "function" ? 2 : 1;
}

// `Digest` of `A.Digest`, or undefined for another type.
function associatedTypeIn(type: string): string | undefined {
  const parsed = parseSwiftType(withoutInout(type));
  return parsed?.kind === "member" && parsed.text.startsWith(`${SELF}.`) ? parsed.name : undefined;
}

// Whether it is an associated type or an Optional of one, which Swift passes by its address.
function isAssociated(type: string): boolean {
  const payload = unwrapOptionalTypeDeclaration(withoutInout(type));
  return payload ? isAssociated(payload) : associatedTypeIn(type) !== undefined;
}

function resolveAssociated(type: string, self: Metadata, protocol: ContextDescriptor): Metadata | undefined {
  const payload = unwrapOptionalTypeDeclaration(withoutInout(type));
  if (!payload) return associatedTypeOf(self, protocol, associatedTypeIn(type)!);
  const resolved = resolveAssociated(payload, self, protocol);
  return (resolved && resolveSwiftType(`Swift.Optional<${typeName(resolved)}>`)) ?? undefined;
}

const associatedTypes = new Map<string, Metadata | undefined>();

export function associatedTypeOf(type: Metadata, protocol: ContextDescriptor, name: string): Metadata | undefined {
  const key = `${type.handle} ${protocol.handle} ${name}`;
  if (!associatedTypes.has(key)) associatedTypes.set(key, findAssociatedType(type, protocol, name));
  return associatedTypes.get(key);
}

// Also one that this protocol only gets from another one that it extends.
function findAssociatedType(type: Metadata, protocol: ContextDescriptor, name: string): Metadata | undefined {
  const table = conformsToProtocol(type, protocol);
  if (!table) return undefined;
  try {
    return new WitnessTable(table, type).associatedType(name);
  } catch {
    const extended = readRequirementSignature(protocol).flatMap((requirement) => requirement.protocol ?? []);
    return extended.reduce<Metadata | undefined>((found, other) => found ?? associatedTypeOf(type, other, name), undefined);
  }
}

// The bridge only gives the types of a call to the callbacks of `attach()`, and not to those of `attachAsync()`.
function withTypesOfAsyncCall({ onEnter, ...others }: SwiftHookCallbacks, { typeRegister, typeParamCount }: ProtocolCode): SwiftHookCallbacks {
  const first = ARM64_X.indexOf(typeRegister);
  const registers = ARM64_X.slice(first, first + 1 + typeParamCount);
  if (registers.length <= typeParamCount) throw new Error("it takes so many arguments that its type parameters are on the stack");
  return {
    ...others,
    onEnter(this: InvocationContext, args) {
      const context = this.context as unknown as Registers;
      Object.assign(this, { generics: registers.map((name) => new Metadata(context[name])) });
      onEnter?.call(this, args);
    },
  };
}

// `attachToFunction` gets the signature and the callbacks for the bridge.
export function attachToProtocolCode(
  address: NativePointer,
  declared: SwiftMethodSignature,
  protocolCode: ProtocolCode,
  declaredCallbacks: SwiftHookCallbacks,
  attachToFunction: (signature: SwiftMethodSignature, callbacks: SwiftHookCallbacks) => InvocationListener,
): InvocationListener {
  const { signature, callbacks } = withPassedValues({ signature: declared, callbacks: declaredCallbacks }, protocolCode.classParams);
  if (signature.thrownTypeName) throw new Error("frooky can't read the error of a method in a protocol that throws only one type of error");
  const { protocol, typeParamCount } = protocolCode;
  const attach = (equal: SwiftMethodSignature, reading: SwiftHookCallbacks) =>
    attachToFunction(equal, signature.isAsync ? withTypesOfAsyncCall(reading, protocolCode) : reading);
  const associatedArgs = signature.argTypeNames.map(isAssociated);
  const associatedResult = isAssociated(signature.retTypeName);
  // An `async` method gets the address of the result as its first argument, and not in x8.
  const hasResultArg = associatedResult && signature.isAsync === true;
  // `A1` of the demangler is the parameter behind `A`, as if both were parameters of the function.
  const ownParams = Array.from({ length: typeParamCount }, (_, i) => genericParamName(0, i + 1));
  const renamed = new Map(ownParams.map((name, i) => [genericParamName(1, i), name]));
  const argTypeNames = signature.argTypeNames.map((type, i) => (associatedArgs[i] ? "Swift.UInt" : substituteGenericSwiftParams(type, renamed)));
  const equal: SwiftMethodSignature = {
    ...signature,
    argTypeNames: hasResultArg ? ["Swift.UInt", ...argTypeNames] : argTypeNames,
    argLabels: hasResultArg ? ["", ...signature.argLabels] : signature.argLabels,
    retTypeName: associatedResult ? "()" : substituteGenericSwiftParams(signature.retTypeName, renamed),
  };
  const args = equal.argTypeNames.map((type, i) => `${equal.argLabels[i] || "_"}: ${type}`).join(", ");
  const effects = `${signature.isAsync ? " async" : ""}${signature.throws ? " throws" : ""}`;
  const text = `Frooky.${signature.methodName}<${[SELF, ...ownParams].join(", ")}>(${args})${effects} -> ${equal.retTypeName}`;
  if (!associatedResult && !associatedArgs.some(Boolean)) return withSymbolAt(address, symbolOf(text), () => attach(equal, callbacks));

  type Call = InvocationContext & { generics: readonly Metadata[]; resultAddress?: NativePointer };
  const valueOf = (call: Call, type: string, at: NativePointer): unknown => {
    const resolved = resolveAssociated(type, call.generics[0], protocol);
    return resolved ? valueAt(resolved, at) : at;
  };
  const { onEnter, onLeave } = callbacks;
  const reading: SwiftHookCallbacks = {
    onEnter(this: InvocationContext, args) {
      const call = this as Call;
      if (associatedResult) call.resultAddress = hasResultArg ? ptr(String(args[0])) : (call.context as unknown as Registers).x8;
      const declared = hasResultArg ? args.slice(1) : args;
      const read = declared.map((arg, i) => (associatedArgs[i] ? valueOf(call, signature.argTypeNames[i], ptr(String(arg))) : arg));
      onEnter?.call(this, read);
    },
    ...(onLeave && {
      onLeave(this: InvocationContext, returnValue, thrown) {
        const call = this as Call;
        const { resultAddress } = call;
        onLeave.call(this, resultAddress && !thrown ? valueOf(call, signature.retTypeName, resultAddress) : returnValue, thrown);
      },
    }),
  };
  return withSymbolAt(address, symbolOf(text), () => attach(equal, reading));
}
