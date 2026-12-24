import type { Direction } from "../decoders/decodable";
import type {
  ArgFilter,
  BaseDecoderSettings,
  ConstantValues,
  CTypeFromBytes,
  DecoderChoice,
  DecoderSettings,
  FrookySettings,
  HookSettings,
  JavaClassFromBytes,
  JavaConstantFields,
  JavaDecoderName,
  MemberLabel,
  MemberName,
  NativeBitmaskPresetName,
  NativeConstantsPresetName,
  NativeDecoderName,
  ObjcDecoderName,
  SdkEnum,
  SetValue,
  Slice,
  SwiftDecoderName,
  WithoutBareConstants,
} from "../frookySettings";

/**
 * Settings of the file, a hook collection or a hook. Every field is optional; missing fields are inherited.
 *
 * @public
 */
export interface InputSettings extends Partial<HookSettings>, Partial<BaseDecoderSettings> {}

/**
 * Settings of a Java hook or a collection of them. Every field is optional; missing fields are inherited.
 *
 * @public
 */
export interface InputJavaHookSettings extends Omit<InputSettings, "nativeStackTrace" | "installEarly"> {}

/**
 * Settings of an Objective-C or Swift hook or a collection of them. Every field is optional; missing fields are inherited.
 *
 * @public
 */
export interface InputIosHookSettings extends Omit<InputSettings, "javaStackTrace" | "installEarly"> {}

/**
 * The decoder `constant` with its constants.
 *
 * @public
 */
export interface InputConstantDecoder<TConstants = ConstantValues> {
  /** Decodes an integer as the name of its constant, e.g. `{ AF_INET: 2, AF_INET6: 10 }`. */
  constant: TConstants;
}

/**
 * The decoder `bitmask` with its constants.
 *
 * @public
 */
export interface InputBitmaskDecoder<TConstants = ConstantValues> {
  /** Decodes an integer as the names of the constants whose bits are set, e.g. `{ O_CREAT: 0x40, O_TRUNC: 0x200 }`. */
  bitmask: TConstants;
}

/**
 * The decoder `as` with a type.
 *
 * @public
 */
export interface InputAsDecoder<TType extends string> {
  /**
   * Shows what the bytes hold as this type, e.g. `java.security.cert.X509Certificate` for a `byte[]`, or `struct timeval` for a
   * `void *` or an `NSData`.
   */
  as: TType;
}

/**
 * The constants of `constant` and `bitmask` in Java hooks: their names and values, or the fields of a class.
 *
 * @public
 */
export type JavaConstants = ConstantValues | JavaConstantFields;

/**
 * The constants of `constant` and `bitmask` in the other hooks: their names and values, or on iOS an enum of Apple's.
 *
 * @public
 */
export type EnumConstants = ConstantValues | SdkEnum;

/**
 * The constants of `constant` in native and Objective-C hooks, also those of system calls, e.g. `socketDomain`.
 *
 * @public
 */
export type CConstants = EnumConstants | NativeConstantsPresetName;

/**
 * The constants of `bitmask` in native and Objective-C hooks, also the flags of system calls, e.g. `openFlags`.
 *
 * @public
 */
export type CFlags = EnumConstants | NativeBitmaskPresetName;

/**
 * How a value is decoded: its decoder and its limits. Every field is optional; missing limits are inherited.
 *
 * @public
 */
export interface InputDecoding<TDecoder> extends Partial<BaseDecoderSettings> {
  /**
   * The decoder to use instead of the one chosen from the type, e.g. `hex`, `{ constant: { AF_INET: 2 } }` or
   * `{ fields: [token] }`. All kinds of hooks share most decoders, and values of C have some of their own, see docs/decoders.md.
   */
  decoder?: TDecoder;
}

/**
 * How the values of a Java class, a field or the result of a method are decoded.
 *
 * @public
 */
export interface InputJavaDecoding extends InputDecoding<InputJavaDecoder> {}

/**
 * How the values of a C type or a field of a C struct are decoded.
 *
 * @public
 */
export interface InputNativeDecoding extends InputDecoding<InputNativeDecoder> {}

/**
 * How the values of an Objective-C class, a field or the result of a method are decoded.
 *
 * @public
 */
export interface InputObjcDecoding extends InputDecoding<InputObjcDecoder> {}

/**
 * How the values of a Swift type or a field of one are decoded.
 *
 * @public
 */
export interface InputSwiftDecoding extends InputDecoding<InputSwiftDecoder> {}

/**
 * A field to show or a method to call: its name, another name for it in the event, and settings if it needs them, e.g.
 * `token`, `[isAdmin, admin]`, `[getIV, { decoder: hex }]` or `[getIV, iv, { decoder: hex }]`.
 *
 * @public
 */
export type InputJavaMember = MemberName | [MemberName, MemberLabel] | [MemberName, InputJavaDecoding] | [MemberName, MemberLabel, InputJavaDecoding];

/**
 * A field of a C struct to show: its name, another name for it in the event, and settings if it needs them, e.g. `fd`,
 * `[len, length]` or `[data, { decoder: hex }]`.
 *
 * @public
 */
export type InputStructMember =
  MemberName | [MemberName, MemberLabel] | [MemberName, InputNativeDecoding] | [MemberName, MemberLabel, InputNativeDecoding];

/**
 * A field of an object or a struct to show, or a method of an object to call: its name, another name for it in the event,
 * and settings if it needs them, e.g. `_token`, `[HTTPMethod, method]` or `[_key, key, { decoder: hex }]`.
 *
 * @public
 */
export type InputObjcMember = MemberName | [MemberName, MemberLabel] | [MemberName, InputObjcDecoding] | [MemberName, MemberLabel, InputObjcDecoding];

/**
 * A field of a struct or a class of Swift to show, or a method to call: its name, another name for it in the event, and settings if it needs
 * them, e.g. `token`, `[isAdmin, admin]` or `[token, { decoder: hex }]`.
 *
 * @public
 */
export type InputSwiftMember =
  MemberName | [MemberName, MemberLabel] | [MemberName, InputSwiftDecoding] | [MemberName, MemberLabel, InputSwiftDecoding];

/**
 * Java hooks: the fields of an object to show, and the methods to call. Both can be combined.
 *
 * @minProperties 1
 * @public
 */
export interface InputJavaMembersDecoder {
  /**
   * Shows these fields of the object, also private ones, e.g. `[token, [mUserId, userId]]`. Reading a field runs no code.
   *
   * @minItems 1
   */
  fields?: InputJavaMember[] | MemberName;

  /**
   * Calls these methods of the object and shows what they return, e.g. `[getName, isAdmin]`. Only methods without
   * arguments can be called. **Use it with care:** it runs code of the app, which can change what the app does. If a field
   * has the value too, use `fields`. A pattern such as
   * `"get*"` only selects public methods whose name starts with `get`, `is` or `has`.
   *
   * @minItems 1
   */
  call?: InputJavaMember[] | MemberName;
}

/**
 * Native hooks: the decoder `fields` with the fields of a struct to show.
 *
 * @public
 */
export interface InputStructFieldsDecoder {
  /**
   * Shows these fields of the struct, e.g. `[fd, [len, length]]`.
   *
   * @minItems 1
   */
  fields: InputStructMember[] | MemberName;
}

/**
 * Objective-C hooks: the fields of an object or a struct to show, and the methods of an object to call. Both can be combined.
 *
 * @minProperties 1
 * @public
 */
export interface InputObjcMembersDecoder {
  /**
   * Shows these fields, e.g. `[_token, [_userId, userId]]`. Reading a field runs no code.
   *
   * @minItems 1
   */
  fields?: InputObjcMember[] | MemberName;

  /**
   * Calls these methods of the object and shows what they return, e.g. `[HTTPMethod, URL]`. Only methods without
   * arguments can be called. **Use it with care:** it runs code of the app, which can change what the app does. If a field
   * has the value too, use `fields`. A pattern only selects
   * the properties of the class.
   *
   * @minItems 1
   */
  call?: InputObjcMember[] | MemberName;
}

/**
 * Swift hooks: the fields of a struct or a class instance to show, and the methods to call. Both can be combined.
 *
 * @minProperties 1
 * @public
 */
export interface InputSwiftMembersDecoder {
  /**
   * Shows these fields, also private ones, e.g. `[token, [isAdmin, admin]]`. Reading a field runs no code.
   *
   * @minItems 1
   */
  fields?: InputSwiftMember[] | MemberName;

  /**
   * Calls these methods of the object and shows what they return, e.g. `[host]` of a `URL`. Only methods without
   * arguments can be called. **Use it with care:** it runs code of the app, which can change what the app does. If a field
   * has the value too, use `fields`. Only methods that
   * Objective-C can call too: those of a type that is a class there, and those marked with `@objc`.
   *
   * @minItems 1
   */
  call?: InputSwiftMember[] | MemberName;
}

/**
 * A decoder of a Java hook: its name, or its name with options, e.g. `{ constant: { class: javax.crypto.Cipher } }` or
 * `{ fields: [token] }`.
 *
 * @public
 */
export type InputJavaDecoder =
  | JavaDecoderName
  | InputConstantDecoder<JavaConstants>
  | InputBitmaskDecoder<JavaConstants>
  | InputAsDecoder<JavaClassFromBytes>
  | InputJavaMembersDecoder;

/**
 * A decoder of a native hook: its name, or its name with options, e.g. `{ constant: { AF_INET: 2 } }` or
 * `{ fields: [fd] }`.
 *
 * @public
 */
export type InputNativeDecoder =
  | WithoutBareConstants<NativeDecoderName>
  | InputConstantDecoder<CConstants>
  | InputBitmaskDecoder<CFlags>
  | InputAsDecoder<CTypeFromBytes>
  | InputStructFieldsDecoder;

/**
 * A decoder of an Objective-C hook: its name, or its name with options, e.g. `{ constant: { NSOrderedSame: 0 } }`,
 * `{ fields: [_token] }` or `{ call: [HTTPMethod] }`.
 *
 * @public
 */
export type InputObjcDecoder<TDecoder extends ObjcDecoderName = ObjcDecoderName> =
  TDecoder | InputConstantDecoder<CConstants> | InputBitmaskDecoder<CFlags> | InputAsDecoder<CTypeFromBytes> | InputObjcMembersDecoder;

/**
 * A decoder of a Swift hook: its name, or its name with options, e.g. `{ constant: { open: 1 } }` or `{ fields: [token] }`.
 *
 * @public
 */
export type InputSwiftDecoder<TDecoder extends SwiftDecoderName = SwiftDecoderName> =
  TDecoder | InputConstantDecoder<EnumConstants> | InputBitmaskDecoder<EnumConstants> | InputSwiftMembersDecoder;

/**
 * What the settings of a parameter and of a return value have in common.
 *
 * @public
 */
export interface InputValueSettings<TDecoder> extends InputDecoding<TDecoder> {
  /**
   * The value the app gets instead of this one, e.g. `false`, `0`, `"text"` or `{ hex: "00ff" }`. The call still
   * runs, and the event shows the replaced one as `originalValue`. Only applies when the filters of the hook match. A
   * native pointer takes `~` (NULL), text or bytes, which frooky writes into the memory the caller passed with
   * `direction: out` or `inout`. Not supported by Swift hooks and for some types, which log a warning instead, see
   * docs/set-values.md.
   */
  set?: SetValue;
}

/**
 * How a return value is decoded. Every field is optional; missing limits are inherited.
 *
 * @public
 */
export interface InputReturnSettings<TDecoder> extends InputValueSettings<TDecoder> {
  /**
   * Only records the call if the decoded return value matches: `{ equals: -1 }`, `{ min: 1, max: 1024 }`,
   * `{ startsWith: /data/ }`, `{ contains: token }` or `{ matches: "^TLSv1" }`, or the opposite with
   * `{ not: { equals: 0 } }`. A list matches if one of its elements does, an object if one of its fields does. A call
   * that ends with an exception has no return value and isn't recorded.
   */
  returnFilter?: ArgFilter;
}

/**
 * The return value of a Java, Objective-C or Swift method: its settings, or the long form with them in `settings`. frooky
 * finds the type itself.
 *
 * @public
 */
export type InputMethodReturn<TDecoder> = InputReturnSettings<TDecoder> | { settings: InputReturnSettings<TDecoder> };

/**
 * How a parameter is decoded. Every field is optional; missing limits are inherited.
 *
 * @public
 */
export interface InputParamSettings<TDecoder> extends InputValueSettings<TDecoder> {
  /** When the parameter is decoded. Default: `"in"`. */
  direction?: Direction;

  /**
   * The part of an array, a buffer or a string that holds the data, e.g. `{ length: len }` or
   * `{ offset: off, length: len }`. On a value without parts, e.g. an `int`, frooky skips the hook.
   */
  slice?: Slice;

  /**
   * Only records the call if the decoded value matches: `{ equals: 7 }`, `{ min: 1, max: 1024 }`,
   * `{ startsWith: button_ }`, `{ contains: token }` or `{ matches: "^(GET|POST)$" }`, or the opposite with `{ not: { equals: 7 } }`. A list matches if one of its elements
   * does, an object if one of its fields does.
   */
  argFilter?: ArgFilter;
}

// Compares with undefined, as `callerFilter: null` removes an inherited filter.
function override<T extends object>(inherited: T, settings: InputSettings): T {
  const entries = Object.entries(inherited).map(([key, value]) => {
    const own = settings[key as keyof InputSettings];
    return [key, own === undefined ? value : own];
  });
  return Object.fromEntries(entries) as T;
}

export function mergeSettings(inherited: FrookySettings, settings: InputSettings = {}): FrookySettings {
  return {
    hookSettings: override(inherited.hookSettings, settings),
    decoderSettings: override(inherited.decoderSettings, settings),
  };
}

const LIMITS: readonly (keyof BaseDecoderSettings)[] = ["maxDepth", "maxItems", "maxLength", "byteFormat"];

// The host replaces `{ enum: LAPolicy }` by its constants. In a map of constants, `enum` can be the name of one.
export function assertNoSdkEnum(settings: unknown): void {
  if (typeof settings !== "object" || settings === null) return;
  if ("enum" in settings && typeof settings.enum === "string") {
    throw new Error(`the host didn't replace the enum '${settings.enum}' by its constants`);
  }
  Object.values(settings).forEach(assertNoSdkEnum);
}

export function normalizeValueSettings(
  settings: Omit<InputParamSettings<DecoderChoice>, "direction"> | InputReturnSettings<DecoderChoice>,
  decoderSettings: BaseDecoderSettings,
): DecoderSettings {
  assertNoSdkEnum(settings.decoder);
  const ownLimits = Object.fromEntries(LIMITS.flatMap((key) => (settings[key] === undefined ? [] : [[key, settings[key]]])));
  return { ...decoderSettings, ...settings, ...(Object.keys(ownLimits).length > 0 && { ownLimits }) };
}

// A hook written as its name or as `[name, settings]`, in its detailed form.
export function toHookDetails<TDetails extends { settings?: InputSettings }>(
  inputHook: string | [string, InputSettings] | TDetails,
  withName: (name: string) => TDetails,
): TDetails {
  if (typeof inputHook === "string") return withName(inputHook);
  if (Array.isArray(inputHook)) return { ...withName(inputHook[0]), settings: inputHook[1] };
  return inputHook;
}
