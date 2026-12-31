import type { DecoderArgValue, DecoderSettings } from "../../frookySettings";

export type DecoderArgRole = "length" | "offset";

const DECODER_ARG_ROLES: readonly DecoderArgRole[] = ["length", "offset"];

export const RETURN_VALUE_DECODER_ARG = "$ret";

export function decoderArgsOf({ slice }: Pick<DecoderSettings, "slice">): Partial<Record<DecoderArgRole, DecoderArgValue>> {
  const decoderArgs: Partial<Record<DecoderArgRole, DecoderArgValue>> = {};
  for (const role of DECODER_ARG_ROLES) {
    const value = slice?.[role];
    if (value !== undefined) decoderArgs[role] = value;
  }
  return decoderArgs;
}

// As the call gives them, e.g. an argument that is decoded.
export type DecoderArgValues = Partial<Record<DecoderArgRole, unknown>>;

export type SliceCounts = Readonly<Partial<Record<DecoderArgRole, number>>>;

// Fails with every decoder.
export class SliceError extends Error {}

// The call gives no count, e.g. as read() returned -1.
export class MissingCountError extends SliceError {}

// How a call says that there is no count: with a negative number. As a `size_t`, that is an integer beyond 2^53, which is decoded as text.
export const isNegativeCount = (value: unknown): boolean =>
  typeof value === "number" ? value < 0 : typeof value === "string" && /^(-\d+|\d{16,})$/.test(value);

function countOf(value: unknown, role: DecoderArgRole): number {
  if (value === null) throw new MissingCountError(`'slice.${role}' is NULL`);
  if (isNegativeCount(value)) throw new MissingCountError(`'slice.${role}' is negative: ${JSON.stringify(value)}`);
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new SliceError(`'slice.${role}' must be a non-negative integer, but it is: ${JSON.stringify(value)}`);
  }
  return value;
}

// The hook file has no `slice` for a pointer that needs one. A decoder for its elements would only show the first one.
export class MissingLengthError extends Error {}

// The numbers of one call. Checked when a decoder reads them, as not every decoder uses the slice.
export class CallSlice implements SliceCounts {
  constructor(private readonly values: DecoderArgValues) {}

  get length(): number | undefined {
    return this.count("length");
  }
  get offset(): number | undefined {
    return this.count("offset");
  }

  private count(role: DecoderArgRole): number | undefined {
    return role in this.values ? countOf(this.values[role], role) : undefined;
  }
}

export function sliceBounds(slice: SliceCounts | undefined, total: number): { start: number; end: number } {
  const start = Math.min(slice?.offset ?? 0, total);
  return { start, end: slice?.length === undefined ? total : Math.min(start + slice.length, total) };
}
