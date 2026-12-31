import type { Constants } from "../decoders/framework/constantNames";
import { same64Bits } from "../decoders/framework/constantNames";
import { ObjectId, TypedValue } from "../decoders/framework/decodedValue";
import type { ArgFilter, ArgFilterCondition, FieldsCondition } from "../frookySettings";

// Whether a call with this decoded argument is recorded.
export type ArgMatcher = (decodedValue: unknown) => boolean;

type Scalar = string | number | boolean;
type ScalarCondition = Exclude<ArgFilterCondition, FieldsCondition>;

const DECIMAL_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
// What `decoder: hex` makes of a number, and an address.
const HEX_NUMBER = /^0x[0-9a-f]+$/i;

// With the constants of the argument's decoder, a number also matches the constant that has it, e.g. `1` the name of it.
export function compileArgFilter(filter: ArgFilter, constants: Constants = {}): ArgMatcher {
  const negated = "not" in filter;
  const condition = negated ? filter.not : filter;
  if ("fields" in condition) {
    const entries = Object.entries(condition.fields).map(([name, subFilter]) => [name, compileArgFilter(subFilter, constants)] as const);
    if (entries.length === 0) throw new Error("'fields' in a filter must name at least one field");
    return (decodedValue) => matchesFields(decodedValue, entries) !== negated;
  }
  const matchesScalar = compileCondition(condition, constants);
  return (decodedValue) => scalarsOf(decodedValue).some(matchesScalar) !== negated;
}

function matchesFields(decodedValue: unknown, entries: readonly (readonly [string, ArgMatcher])[]): boolean {
  const value = unwrapTyped(decodedValue);
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return entries.every(([name, matchesField]) => Object.hasOwn(record, name) && matchesField(record[name]));
}

export function compileCondition(condition: ScalarCondition, constants: Constants = {}): (value: Scalar) => boolean {
  if ("equals" in condition) {
    const { equals } = condition;
    const expected = String(equals);
    // The name of a constant stands for its number, as the event only has a name that no other constant shares.
    const named = typeof equals === "string" && Object.hasOwn(constants, equals) ? constants[equals] : undefined;
    const wanted = named ?? equals;
    const names = new Set<Scalar>(Object.keys(constants).filter((name) => isSameConstant(constants[name], wanted)));
    const isWanted = (value: Scalar) => String(value) === expected || names.has(value);
    if (named !== undefined) return (value) => isWanted(value) || isSameConstant(value, named) || hasFlag(value, named);
    if (typeof equals !== "number") return isWanted;
    return (value) => isWanted(value) || isSameNumber(hexOrNumber(value), equals);
  }
  if ("startsWith" in condition) {
    return (value) => String(value).startsWith(condition.startsWith);
  }
  if ("contains" in condition) {
    return (value) => String(value).includes(condition.contains);
  }
  if ("matches" in condition) {
    const regExp = new RegExp(condition.matches);
    return (value) => regExp.test(String(value));
  }
  const { min = -Infinity, max = Infinity } = condition;
  if (min > max) throw new Error(`min ${min} is greater than max ${max}`);
  const named = (value: Scalar): Scalar => (typeof value === "string" && Object.hasOwn(constants, value) ? constants[value] : value);
  return (value) => {
    const number = asNumber(named(value));
    return (number >= min || isFloatOf(number, min)) && (number <= max || isFloatOf(number, max));
  };
}

// `bitmask` shows the bits without a name together, as one hex text.
function hasFlag(value: Scalar, flag: Scalar): boolean {
  if (typeof value !== "string" || !HEX_NUMBER.test(value) || typeof flag === "boolean" || !/^-?\d+$/.test(String(flag))) return false;
  const rest = BigInt(value);
  const bits = BigInt.asUintN(rest < 2n ** 32n ? 32 : 64, BigInt(flag));
  return bits !== 0n && (rest & bits) === bits;
}

function hexOrNumber(value: Scalar): number {
  if (typeof value === "number") return value;
  return typeof value === "string" && HEX_NUMBER.test(value) ? Number(value) : NaN;
}

// Infinity in Java, C, Objective-C and Swift.
const INFINITE = /^(-?)(?:inf|Infinity)$/;

// Decoders return integers beyond 2^53 as decimal text.
function asNumber(value: Scalar): number {
  const infinite = typeof value === "string" ? INFINITE.exec(value) : null;
  if (infinite) return infinite[1] ? -Infinity : Infinity;
  return typeof value === "string" && DECIMAL_NUMBER.test(value) ? Number(value) : hexOrNumber(value);
}

// An integer beyond 2^53 is text on both sides.
function isSameConstant(constant: Scalar, equals: Scalar): boolean {
  if (typeof constant === "number" && typeof equals === "number") return isSameNumber(constant, equals);
  return constant === equals || same64Bits(constant) === String(equals) || String(constant) === same64Bits(equals);
}

function isSameNumber(value: number, expected: number): boolean {
  return value === expected || isFloatOf(value, expected) || (is32Bit(value) && is32Bit(expected) && (value | 0) === (expected | 0));
}

// A 32-bit `float` of 3.14 holds 3.140000104904175.
function isFloatOf(value: number, decimal: number): boolean {
  return !Number.isInteger(decimal) && value === Math.fround(decimal);
}

// 32 bits are one number signed and another one unsigned, e.g. -1 and 0xffffffff.
function is32Bit(number: number): boolean {
  return Number.isInteger(number) && number >= -0x80000000 && number <= 0xffffffff;
}

// The value itself, or the elements of a list and the fields of an object, but not what these contain.
function scalarsOf(decodedValue: unknown): Scalar[] {
  const value = unwrapTyped(decodedValue);
  const candidates = typeof value === "object" && value !== null ? Object.values(value).map(unwrapTyped) : [value];
  return candidates.filter(isScalar);
}

function isScalar(value: unknown): value is Scalar {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

// Runtime-typed values, e.g. a java.lang.Object holding a String, name their type, and an object in a value can have its id.
function unwrapTyped(value: unknown): unknown {
  while (value instanceof TypedValue || value instanceof ObjectId) value = value.value;
  return value;
}
