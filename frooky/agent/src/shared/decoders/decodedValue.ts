export interface DecodedValue {
  type: string;
  name?: string;
  // What `set` replaced. `value` is then what the app got.
  originalValue?: any;
  value?: any;
  // Of `decoder: hashCode`: the `hashCode` of the events about this object. `value` is then its class.
  hashCode?: string;
}

export type DecodedErrno = { number: number; name: string | null; message: string | null };

export interface DecodedReturnValue extends DecodedValue {
  // Only of native hooks with `errno: true`: `null` if the call didn't fail.
  errno?: DecodedErrno | null;
}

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
