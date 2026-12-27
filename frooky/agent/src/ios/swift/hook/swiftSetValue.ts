import type { Param, RetType } from "../../../shared/decoders/framework/decodable";
import type { SetValue } from "../../../shared/frookySettings";
import { bitsFromNumber, writeFloatRegister } from "../../../shared/gum/nativeFloatArgs";
import {
  describeSetError,
  integerBits,
  setInteger,
  setNotSupported,
  setNumber,
  SetNotSupported,
  warnValueNotSet,
} from "../../../shared/hook/setValue";
import { FUNDAMENTAL_TYPE_SIZES } from "../../../shared/native/decoders/helpers/nativeFridaType";
import { decodeImportedCMemory, importedCKindOf } from "../../native/decoders/helpers/importedCTypes";
import { plainReaderOf } from "../decoders/helpers/swiftMemoryReaders";
import { cTypeOfNumber } from "../decoders/helpers/swiftNumbers";
import type { ValuePlace } from "../swiftBridgeWorkarounds";
import { immortalString, placesOfValues, releaseBridgeObject, resolveSwiftType } from "../swiftBridgeWorkarounds";
import type { SwiftMethodSignature } from "../swiftMethodDeclaration";
import { isInout } from "../swiftMethodDeclaration";
import { unwrapOptionalTypeDeclaration } from "../swiftTypeNames";

const STRING_SIZE = 16;
const STRING_OBJECT_OFFSET = 8;

// The memory of a value, from which its registers are loaded, and the value as a decoder gets it.
type BuiltValue = { memory: NativePointer; size: number; isString: boolean; decoded: unknown };
type RegisterWrite = { index: number; bits: NativePointer; floatLength?: 4 | 8 };
type PlannedArg = { paramIndex: number; value: unknown; writes: RegisterWrite[] };
type PlannedMemory = { paramIndex: number; register: string; built: BuiltValue };

export type SwiftValueChanges = {
  args: PlannedArg[];
  // Of `inout` parameters, before and after the call.
  memoryIn: PlannedMemory[];
  memoryOut: PlannedMemory[];
  result?: { value: unknown; writes: RegisterWrite[]; isString: boolean };
  changedIn: ReadonlySet<number>;
  changedOut: ReadonlySet<number>;
};

function writeNumber(memory: NativePointer, type: string, set: SetValue): number | undefined {
  const cType = cTypeOfNumber(type);
  if (cType === undefined) return undefined;
  const size = FUNDAMENTAL_TYPE_SIZES[cType];
  if (cType === "bool") {
    if (typeof set !== "boolean") throw setNotSupported(type, set, "needs true or false");
    memory.writeU8(set ? 1 : 0);
  } else if (cType === "float") memory.writeFloat(setNumber(type, set));
  else if (cType === "double") memory.writeDouble(setNumber(type, set));
  else {
    // Only its own bytes: the tag of an Optional comes right after them.
    const word = Memory.alloc(8).writePointer(integerBits(setInteger(type, set, size * 8, !cType.startsWith("u"))));
    Memory.copy(memory, word, size);
  }
  return size;
}

function readerOf(type: string): (address: NativePointer) => unknown {
  const metadata = resolveSwiftType(type);
  const read = metadata && plainReaderOf(metadata);
  if (read) return read;
  const cKind = importedCKindOf(type);
  if (cKind) return (address) => decodeImportedCMemory(cKind, address);
  throw new SetNotSupported(`frooky doesn't know the type '${type}'`);
}

function buildValue(type: string, set: SetValue): BuiltValue {
  const wrapped = unwrapOptionalTypeDeclaration(type);
  const valueType = wrapped ?? type;
  const memory = Memory.alloc(STRING_SIZE + 8);
  const isString = valueType === "Swift.String";
  let size: number | undefined;
  if (set === null) {
    if (wrapped === undefined) throw setNotSupported(type, set, "only an Optional can be nil");
    // The `nil` of a String is in its own bits, and is all zeros.
    if (isString) size = STRING_SIZE;
    else if (valueType === "Swift.Bool") memory.writeU8(2);
    else if (cTypeOfNumber(valueType)) memory.add(FUNDAMENTAL_TYPE_SIZES[cTypeOfNumber(valueType)!]).writeU8(1);
    else throw setNotSupported(type, set, "a Swift hook can only set numbers, `Bool` and `String`");
  } else if (isString) {
    if (typeof set !== "string") throw setNotSupported(type, set, "needs a text");
    memory.writeByteArray(immortalString(set));
    size = STRING_SIZE;
  } else {
    size = writeNumber(memory, valueType, set);
    if (size === undefined) throw setNotSupported(type, set, "a Swift hook can only set numbers, `Bool` and `String`");
  }
  const metadata = resolveSwiftType(type);
  return { memory, size: metadata?.typeLayout.size ?? size!, isString, decoded: readerOf(type)(memory) };
}

function writesOf({ memory }: BuiltValue, place: ValuePlace): RegisterWrite[] {
  if (place.kind === "address") throw new SetNotSupported("Swift passes it by address");
  return place.registers.map(({ offset, size, cls, index }) => {
    const at = memory.add(offset);
    if (cls === "float") return { index, bits: bitsFromNumber(at.readFloat(), 4), floatLength: 4 };
    if (cls === "double") return { index, bits: bitsFromNumber(at.readDouble(), 8), floatLength: 8 };
    // The bits that a smaller value doesn't use don't count.
    const word = Memory.alloc(8);
    Memory.copy(word, at, Math.min(size, 8));
    return { index, bits: word.readPointer() };
  });
}

// Builds what the `set` of a hook writes, once when it is installed, and reports a value that can't be set.
export function planSwiftValueChanges(
  target: string,
  params: readonly Param[],
  returns: RetType | undefined,
  signature: SwiftMethodSignature,
): SwiftValueChanges {
  const args: PlannedArg[] = [];
  const memoryIn: PlannedMemory[] = [];
  const memoryOut: PlannedMemory[] = [];
  const attempt = (what: string, plan: () => void) => {
    try {
      plan();
    } catch (e) {
      warnValueNotSet(target, what, describeSetError(e));
    }
  };

  let places: ValuePlace[] | undefined;
  params.forEach(({ type, name, direction, settings: { set } }, paramIndex) => {
    if (set === undefined) return;
    attempt(`'set' of the parameter ${name ? `'${name}'` : `#${paramIndex}`}`, () => {
      const built = buildValue(type, set);
      places ??= placesOfValues(signature.argTypeNames);
      const place = places[paramIndex];
      if (!place) throw new SetNotSupported("it is passed on the stack, or after a value of a type that frooky doesn't know");
      if (isInout(signature.argTypeNames[paramIndex])) {
        if (place.kind !== "address") throw new SetNotSupported("frooky doesn't know its address");
        if (direction === "out" && signature.isAsync) throw new SetNotSupported("an `async` method can change it on another thread");
        (direction === "out" ? memoryOut : memoryIn).push({ paramIndex, register: place.register, built });
        return;
      }
      if (direction !== "in") throw new SetNotSupported("only an `inout` parameter can change after the call");
      args.push({ paramIndex, value: built.decoded, writes: writesOf(built, place) });
    });
  });

  let result: SwiftValueChanges["result"];
  if (returns?.settings.set !== undefined) {
    attempt("'set' of the return value", () => {
      if (signature.isAsync) throw new SetNotSupported("frooky can't change the result of an `async` method");
      const built = buildValue(returns.type, returns.settings.set!);
      result = { value: built.decoded, writes: writesOf(built, placesOfValues([signature.retTypeName])[0]), isString: built.isString };
    });
  }
  return {
    args,
    memoryIn,
    memoryOut,
    result,
    changedIn: new Set([...args, ...memoryIn].map(({ paramIndex }) => paramIndex)),
    changedOut: new Set(memoryOut.map(({ paramIndex }) => paramIndex)),
  };
}

export function writeRegisters(context: CpuContext, writes: readonly RegisterWrite[]): void {
  const registers = context as unknown as Record<string, NativePointer>;
  for (const { index, bits, floatLength } of writes) {
    if (floatLength) writeFloatRegister(context, index, floatLength, bits);
    else registers[`x${index}`] = bits;
  }
}

export const addressesOf = (context: CpuContext, planned: readonly PlannedMemory[]): NativePointer[] =>
  planned.map(({ register }) => (context as unknown as Record<string, NativePointer>)[register]);

// The variable of the caller owns its String, so the one it had is released.
export function writeMemory(planned: readonly PlannedMemory[], addresses: readonly NativePointer[]): void {
  planned.forEach(({ built: { memory, size, isString } }, i) => {
    const address = addresses[i];
    const previous = isString ? address.add(STRING_OBJECT_OFFSET).readPointer() : undefined;
    Memory.copy(address, memory, size);
    if (previous) releaseBridgeObject(previous);
  });
}

// The caller owns the String that a function returns and would have released it.
export function writeResult(context: CpuContext, { writes, isString }: NonNullable<SwiftValueChanges["result"]>): void {
  const previous = isString ? (context as Arm64CpuContext).x1 : undefined;
  writeRegisters(context, writes);
  if (previous) releaseBridgeObject(previous);
}
