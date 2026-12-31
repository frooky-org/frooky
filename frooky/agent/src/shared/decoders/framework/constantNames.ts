import type { DecoderChoice, NativeBitmaskPresetName, NativeConstantsPresetName } from "../../frookySettings";
import type { BaseDecoderResolver } from "./baseDecoderResolver";
import { constantsWithValues, decoderParts } from "./decoderChoice";
import type { DecoderContext } from "./decoderTypes";

// An integer beyond 2^53 is text. A constant of a Java class can also be a boolean or a character.
type Constant = number | string | boolean;
export type Constants = Readonly<Record<string, Constant>>;

export type ConstantSet = {
  constants: Constants;
  enumMask?: number;
  enumConstants?: Record<string, number>;
};

// What an operating system defines for one architecture: the constants of its system calls and the names of errno.
export type SystemConstants = {
  presets: Record<NativeBitmaskPresetName | NativeConstantsPresetName, ConstantSet>;
  errnoNames: Record<number, string>;
};

// 64 bits as unsigned 32-bit halves so the hot path avoids UInt64 allocations.
type Bits = { lo: number; hi: number };

type Flag = Bits & { name: string; order: number };

type CompiledConstantSet = {
  // By the size of the value, as a constant below 0 has as many bits as this one.
  flagsBySize: Map<number, Flag[]>;
  zeroName?: string;
  enumMask?: Bits;
  enumNames?: Map<number, string>;
};

const TWO_POW_32 = 2 ** 32;

const numberBits = (n: number): Bits => ({ lo: n >>> 0, hi: Math.floor(n / TWO_POW_32) >>> 0 });

const uint64Bits = (n: UInt64): Bits => ({ lo: n.and(0xffffffff).toNumber(), hi: n.shr(32).toNumber() });

function bitsOf64(constant: Constant): Bits {
  if (typeof constant !== "string") return numberBits(Number(constant));
  const bits = BigInt.asUintN(64, BigInt(constant));
  return { lo: Number(bits & 0xffffffffn), hi: Number(bits >> 32n) };
}

function bitsOf(constant: Constant, size: number): Bits {
  const { lo, hi } = bitsOf64(constant);
  if (size === 64 || typeof constant !== "number" || constant >= 0 || constant < -(2 ** (size - 1))) return { lo, hi };
  return { lo: lo % 2 ** size, hi: 0 };
}

function popcount32(n: number): number {
  n = n - ((n >>> 1) & 0x55555555);
  n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
  return Math.imul((n + (n >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

const keyOf = (value: Constant): string => String(typeof value === "boolean" ? Number(value) : value);

function nameByValue(constants: Constants): Map<string, string> {
  const names = new Map<string, string>();
  for (const [name, value] of Object.entries(constants)) {
    const key = keyOf(value);
    if (!names.has(key)) names.set(key, name);
  }
  return names;
}

const nameCache = new WeakMap<Constants, Map<string, string>>();
const setCache = new WeakMap<ConstantSet, CompiledConstantSet>();

function compileFlags(constants: Constants, size: number): Flag[] {
  return Object.entries(constants)
    .map(([name, value], order) => ({ name, order, ...bitsOf(value, size) }))
    .filter(({ lo, hi }) => lo !== 0 || hi !== 0)
    .map((flag) => ({ flag, count: popcount32(flag.lo) + popcount32(flag.hi) }))
    .sort((a, b) => b.count - a.count || a.flag.order - b.flag.order)
    .map(({ flag }) => flag);
}

function compileConstantSet(set: ConstantSet): CompiledConstantSet {
  const compiled: CompiledConstantSet = {
    flagsBySize: new Map(),
    zeroName: Object.entries(set.constants).find(([, value]) => value === 0)?.[0],
  };
  if (set.enumMask !== undefined && set.enumConstants) {
    compiled.enumMask = numberBits(set.enumMask);
    compiled.enumNames = new Map();
    for (const [name, value] of Object.entries(set.enumConstants)) {
      if (!compiled.enumNames.has(value)) compiled.enumNames.set(value, name);
    }
  }
  return compiled;
}

// `size` is the one of the type of the value, in bits.
export function decodeConstant<T extends number | string | boolean>(value: T, constants: Constants, size?: number): T | string {
  let names = nameCache.get(constants);
  if (!names) {
    names = nameByValue(constants);
    nameCache.set(constants, names);
  }
  return names.get(keyOf(value)) ?? names.get(sameBits(value, size) ?? "") ?? value;
}

// The same bits read unsigned instead of signed or the other way round: 0x80000000 and -2147483648 are one constant.
function sameBits(value: Constant, size = 0): string | undefined {
  if (size === 64) return typeof value === "number" && value < 0 ? String(BigInt.asUintN(64, BigInt(value))) : same64Bits(value);
  if (typeof value !== "number" || size === 0 || size > 64) return undefined;
  return String(value < 0 ? value + 2 ** size : value - 2 ** size);
}

const LARGE_INTEGER = /^-?\d{16,}$/;

// As sameBits(), of an integer that is text, as it is beyond 2^53: "18446744073709551615" and "-1".
export function same64Bits(value: Constant): string | undefined {
  if (typeof value !== "string" || !LARGE_INTEGER.test(value)) return undefined;
  const integer = BigInt(value);
  return String(integer < 0n ? BigInt.asUintN(64, integer) : BigInt.asIntN(64, integer));
}

// Matches flags with more bits first so composite flags (e.g. O_SYNC) consume their subset flags.
export function decodeBitmask(bits: UInt64, set: ConstantSet, size: number): string[] {
  let compiled = setCache.get(set);
  if (!compiled) {
    compiled = compileConstantSet(set);
    setCache.set(set, compiled);
  }
  const names: string[] = [];
  let { lo, hi } = uint64Bits(bits);
  let flags = compiled.flagsBySize.get(size);
  if (!flags) compiled.flagsBySize.set(size, (flags = compileFlags(set.constants, size)));
  const { enumMask, enumNames } = compiled;
  if (enumMask && enumNames) {
    const field = ((lo & enumMask.lo) >>> 0) + ((hi & enumMask.hi) >>> 0) * TWO_POW_32;
    const name = enumNames.get(field);
    if (name !== undefined) {
      names.push(name);
      lo = (lo & ~enumMask.lo) >>> 0;
      hi = (hi & ~enumMask.hi) >>> 0;
    }
  }

  const matched: Flag[] = [];
  for (const flag of flags) {
    if ((lo & flag.lo) >>> 0 === flag.lo && (hi & flag.hi) >>> 0 === flag.hi) {
      matched.push(flag);
      lo = (lo & ~flag.lo) >>> 0;
      hi = (hi & ~flag.hi) >>> 0;
    }
  }
  // Restore declaration order rather than popcount match order.
  matched.sort((a, b) => a.order - b.order);
  for (const flag of matched) names.push(flag.name);

  if (lo !== 0 || hi !== 0) {
    names.push(`0x${hi !== 0 ? hi.toString(16) + lo.toString(16).padStart(8, "0") : lo.toString(16)}`);
  } else if (names.length === 0 && compiled.zeroName !== undefined) {
    names.push(compiled.zeroName);
  }
  return names;
}

// Without the constants that share their value with another one, and the first two of these.
export function unambiguousConstants<T>(constants: Readonly<Record<string, T>>): {
  constants: Readonly<Record<string, T>>;
  sameValue?: [string, string];
} {
  const namesOf = new Map<unknown, string[]>();
  for (const [name, value] of Object.entries(constants)) {
    const names = namesOf.get(value);
    if (names) names.push(name);
    else namesOf.set(value, [name]);
  }
  const shared = [...namesOf.values()].find((names) => names.length > 1);
  if (!shared) return { constants };
  return {
    constants: Object.fromEntries(Object.entries(constants).filter(([, value]) => namesOf.get(value)!.length === 1)),
    sameValue: [shared[0], shared[1]],
  };
}

// Of a map in the hook file. frooky's own tables have no value twice.
function constantsOfMap({ options, origin, resolver, type }: DecoderContext<any>, asBits: boolean): Constants | undefined {
  const map = constantsWithValues({ constant: options });
  if (!map || origin !== "hookFile") return map;
  const { constants, sameValue } = unambiguousConstants(map);
  if (sameValue) {
    resolver.warnOnce(
      `Decoder '${asBits ? "bitmask" : "constant"}' can't name some values of ${resolver.describe(type)}: ${sameValue.join(" and ")} have the ` +
        "same value. Leave out the one that isn't meant",
    );
  }
  return constants;
}

// What the hook file or a registry names, e.g. `{ constant: { AF_INET: 2 } }`, or the constants of a class or a system.
export function constantsOf(context: DecoderContext<any>, asBits: boolean, example: string): ConstantSet {
  const { options, origin, resolver, type } = context;
  if (typeof options === "string") return resolver.systemConstants(options);
  const constants = constantsOfMap(context, asBits) ?? resolver.namedConstants(options, type, asBits, origin);
  if (!constants) throw new Error(`it needs its constants, e.g. '${example}'`);
  return { constants };
}

// The numbers of the names that `constant` and `bitmask` decode to, or undefined for another decoder.
export function constantsForFilter(decoder: DecoderChoice, resolver: BaseDecoderResolver<any>): Constants | undefined {
  const { name, options } = decoderParts(decoder);
  if (name !== "constant" && name !== "bitmask") return undefined;
  try {
    if (typeof options !== "string") return constantsWithValues(decoder) ?? resolver.namedConstants(options);
    const { constants, enumConstants } = resolver.systemConstants(options);
    return { ...enumConstants, ...constants };
  } catch {
    // The decoder logs why it has no constants, and the next one decodes the number.
    return undefined;
  }
}
