import type {
  DecodedErrno,
  DecodedException,
  DecodedReturnValue as OutputDecodedReturnValue,
  DecodedValue as OutputDecodedValue,
} from "../../output/frookyOutput";

export type { DecodedErrno, DecodedException };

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

// Of a text as `toString()` of Java writes it: the type and what it says.
export function exceptionOfText(type: string, text: string): DecodedException {
  if (text === type) return { type };
  return { type, value: text.startsWith(`${type}: `) ? text.slice(type.length + 2) : text };
}

export type DecodedArgs = {
  in?: DecodedValue[];
  out?: DecodedValue[];
};

// A value with the id of the object that it shows.
export class ObjectId {
  // Whether the value is the name of the class. The output of Java writes it like a type.
  declare readonly namesClass?: true;

  constructor(
    readonly value: unknown,
    readonly objectId: string,
    isClassName = false,
  ) {
    if (isClassName) markAsClassName(this);
  }
}

// Not a field of the event, so neither JSON nor a copy of the value has it.
function markAsClassName(value: object): void {
  Object.defineProperty(value, "namesClass", { value: true });
}

export const namesClass = (value: object): boolean => (value as { namesClass?: boolean }).namesClass === true;

function withId<T extends object>(target: T, id: ObjectId): T & { objectId: string } {
  if (id.namesClass) markAsClassName(target);
  return Object.assign(target, { objectId: id.objectId });
}

// The id is always next to the value of the argument, also if that names its own type.
export function decodedValueOf(type: string, name: string | undefined, shown: unknown): DecodedValue {
  if (shown instanceof ObjectId) return withId({ type, name, value: shown.value }, shown);
  if (!(shown instanceof TypedValue) || shown.objectId === undefined) return { type, name, value: shown };
  const inner = new TypedValue(shown.type, shown.value);
  if (namesClass(shown)) markAsClassName(inner);
  return { type, name, value: inner, objectId: shown.objectId };
}

// A value in a value that names its type. A class, as an object of the app can have the fields `type` and `value` too.
export class TypedValue implements DecodedValue {
  declare readonly objectId?: string;

  constructor(
    readonly type: string,
    readonly value: unknown,
  ) {}
}

export function withType(type: string, decoded: unknown): TypedValue {
  if (!(decoded instanceof ObjectId)) return new TypedValue(type, decoded);
  return withId(new TypedValue(type, decoded.value), decoded);
}
