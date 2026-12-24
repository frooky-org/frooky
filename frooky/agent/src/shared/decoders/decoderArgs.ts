import type { DecoderArgValue, DecoderSettings } from "../frookySettings";

export type DecoderArgRole = "length" | "offset";

export const DECODER_ARG_ROLES: readonly DecoderArgRole[] = ["length", "offset"];

export const RETURN_VALUE_DECODER_ARG = "$ret";

export function decoderArgsOf({ slice }: Pick<DecoderSettings, "slice">): Partial<Record<DecoderArgRole, DecoderArgValue>> {
  const decoderArgs: Partial<Record<DecoderArgRole, DecoderArgValue>> = {};
  for (const role of DECODER_ARG_ROLES) {
    const value = slice?.[role];
    if (value !== undefined) decoderArgs[role] = value;
  }
  return decoderArgs;
}

export type DecoderArgValues = Partial<Record<DecoderArgRole, unknown>>;

// Fails with every decoder.
export class SliceError extends Error {}

// The call gives no count, e.g. as read() returned -1.
export class MissingCountError extends SliceError {}

// Accepts decimal text, as which an integer beyond 2^53 is decoded.
export function countArg(args: DecoderArgValues | undefined, role: DecoderArgRole): number | undefined {
  if (!args || !(role in args)) return undefined;
  const value = args[role];
  if (value === null) throw new MissingCountError(`'slice.${role}' is NULL`);
  const count = typeof value === "number" ? value : typeof value === "string" && /^-?\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(count)) {
    throw new SliceError(`'slice.${role}' must be a non-negative integer, but it is: ${JSON.stringify(value)}`);
  }
  if (count < 0) {
    throw new MissingCountError(`'slice.${role}' is negative: ${JSON.stringify(value)}`);
  }
  return count;
}

export function sliceBounds(args: DecoderArgValues | undefined, total: number): { start: number; end: number } {
  const start = Math.min(countArg(args, "offset") ?? 0, total);
  const length = countArg(args, "length");
  return { start, end: length === undefined ? total : Math.min(start + length, total) };
}
