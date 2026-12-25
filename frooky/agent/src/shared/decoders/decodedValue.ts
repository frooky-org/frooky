import type { DecodedErrno, DecodedReturnValue as OutputDecodedReturnValue, DecodedValue as OutputDecodedValue } from "../output/frookyOutput";

export type { DecodedErrno };

// Before serialization, `value` and `originalValue` can hold `TypedValue` or Frida 64-bit integer wrappers.
export type DecodedValue = Omit<OutputDecodedValue, "value" | "originalValue"> & {
  originalValue?: any;
  value?: any;
};

export type DecodedReturnValue = Omit<OutputDecodedReturnValue, "value" | "originalValue"> & {
  originalValue?: any;
  value?: any;
};

export const VOID_RETURN_VALUE: DecodedReturnValue = Object.freeze({ type: "void", value: null });

export type DecodedArgs = {
  in?: DecodedValue[];
  out?: DecodedValue[];
};

export class ObjectId {
  constructor(
    readonly value: string,
    readonly hashCode: string,
  ) {}
}

// A value in a value that names its type. A class, as an object of the app can have the fields `type` and `value` too.
export class TypedValue implements DecodedValue {
  declare readonly hashCode?: string;

  constructor(
    readonly type: string,
    readonly value: unknown,
  ) {}
}

export function withType(type: string, decoded: unknown): TypedValue {
  if (!(decoded instanceof ObjectId)) return new TypedValue(type, decoded);
  return Object.assign(new TypedValue(type, decoded.value), { hashCode: decoded.hashCode });
}
