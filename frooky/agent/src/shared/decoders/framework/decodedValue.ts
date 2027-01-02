import type {
  DecodedErrno,
  DecodedException,
  DecodedReturnValue as OutputDecodedReturnValue,
  DecodedValue as OutputDecodedValue,
} from "../../output/frookyOutput";

export type { DecodedErrno, DecodedException };

// Before serialization, `value` and `originalValue` can hold `TypedValue` or Frida 64-bit integer wrappers. An event shows the type of a
// `TypedValue` in `value` as `objectClass`, see `withObjectClass()`.
export type DecodedValue = Omit<OutputDecodedValue, "value" | "originalValue" | "objectClass"> & {
  originalValue?: any;
  value?: any;
};

export type DecodedReturnValue = Omit<OutputDecodedReturnValue, "value" | "originalValue" | "objectClass"> & {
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

// A value with the id of the object that it shows, if the hook file asks for it.
export class ObjectId {
  constructor(
    readonly value: unknown,
    readonly objectId: string,
  ) {}
}

// The id is always next to the value of the argument, also if that names its own type.
export function decodedValueOf(type: string, name: string | undefined, shown: unknown): DecodedValue {
  if (shown instanceof ObjectId) return { type, name, value: shown.value, objectId: shown.objectId };
  if (!(shown instanceof TypedValue) || shown.objectId === undefined) return { type, name, value: shown };
  const value = shown instanceof ClassAndIdValue ? new ClassAndIdValue(shown.type, shown.value) : new TypedValue(shown.type, shown.value);
  return { type, name, value, objectId: shown.objectId };
}

// A value in a value that names its type. A class, as an object of the app can have the fields `type` and `value` too.
export class TypedValue implements DecodedValue {
  declare readonly objectId?: string;

  constructor(
    readonly type: string,
    readonly value: unknown,
  ) {}
}

// An object as frooky writes it if its class has no text, e.g. `com.example.Session@75da55a`. A class of its own, as the app can have a
// string that looks the same.
export class ClassAndIdValue extends TypedValue {}

export function withType(type: string, decoded: unknown, isClassAndId = false): TypedValue {
  const Value = isClassAndId ? ClassAndIdValue : TypedValue;
  if (!(decoded instanceof ObjectId)) return new Value(type, decoded);
  return Object.assign(new Value(type, decoded.value), { objectId: decoded.objectId });
}

// An argument or a return value as an event shows it. What `set` replaced can be of another class than the value, so it keeps its own.
export function withObjectClass<T extends DecodedValue>(decoded: T): T & { objectClass?: string } {
  const { value: typed } = decoded;
  if (!(typed instanceof TypedValue)) return decoded;
  const { type, name, originalValue } = decoded;
  const objectClass = typed instanceof ClassAndIdValue ? undefined : typed.type;
  // For the order of the fields.
  const first = { type, name, originalValue, objectClass };
  return { ...first, ...decoded, value: typed.value };
}
