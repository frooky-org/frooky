import type { BaseDecoderSettings, FrookySettings, SwiftDecoderName, WithoutBareConstants } from "../frookySettings";
import type { SwiftHookDeclaration, SwiftParamDeclaration } from "../hook/hookDeclaration";
import type { InputParam, SwiftValueType } from "./inputDecodableTypes";
import { inputValueParts, normalizeInputMethodReturn } from "./inputDecodableTypes";
import type { InputMethodReturn, InputIosHookSettings, InputSwiftDecoder } from "./inputSettings";
import { mergeSettings, normalizeValueSettings, toHookDetails } from "./inputSettings";

/**
 * A Swift method: its name, e.g. `authenticate`, which hooks every overload, or its name with the argument labels as
 * in the Swift documentation, e.g. `authenticate(user:password:)`, which hooks only that overload (`_` for an
 * unlabeled argument). A `*` in the name matches any characters, e.g. `load*`. Or the mangled symbol of one method,
 * e.g. `$s5MyApp14LoginViewModelC12authenticate4user8passwordSbSS_SStF`, also with a leading `_` as in a Mach-O
 * symbol table.
 *
 * @pattern ^([A-Za-z_*][A-Za-z0-9_*]*(\(([A-Za-z_][A-Za-z0-9_]*:)*\))?|_?(\$[sS]|_T0)[A-Za-z0-9_$]+)$
 * @public
 */
export type SwiftMethodName = string;

/**
 * The name of a Swift type, optionally qualified with its module, e.g. `LoginViewModel` or `MyApp.LoginViewModel`. A
 * `*` matches any characters of the module-qualified name, e.g. `MyApp.*ViewModel`.
 *
 * @pattern ^[A-Za-z_*][A-Za-z0-9_.*]*$
 * @public
 */
export type SwiftTypeName = string;

/**
 * A parameter of a Swift method: one per argument, with its type as in the method's declaration, e.g. `String`, `[Int]`,
 * `Int?`, `Data.Base64DecodingOptions` or `MyApp.Credentials`. Its name is the argument label by default.
 *
 * @public
 */
export type InputSwiftParam = InputParam<SwiftValueType, InputSwiftDecoder>;

/**
 * Detailed declaration of a Swift method hook.
 *
 * @public
 */
export interface InputSwiftHookDetails {
  /** The method, e.g. `authenticate`, `authenticate(user:password:)` or a mangled symbol such as `$s5MyApp...F`. */
  method: SwiftMethodName;

  /**
   * Parameters of the overload to hook, in order, without the implicit `self`: one per argument, each with its type as
   * in the method's declaration. Their types select the overload. Without `params`, all overloads are hooked, and every
   * argument is decoded by its type in the method's symbol and named by its argument label.
   */
  params?: InputSwiftParam[];

  /** How the return value is decoded. The return type is read from the method's symbol; no type is declared. */
  returns?: InputMethodReturn<InputSwiftDecoder<WithoutBareConstants<SwiftDecoderName>>>;

  /** Settings for this method. Override the collection's settings. */
  settings?: InputIosHookSettings;
}

/**
 * A Swift method hook: a method, a `[method, settings]` tuple, or a detailed declaration.
 *
 * @public
 */
export type InputSwiftHook = SwiftMethodName | [SwiftMethodName, InputIosHookSettings] | InputSwiftHookDetails;

/**
 * Collection of hooks on methods of one Swift class, struct, enum or protocol. frooky finds the methods by their symbols,
 * which the app's own types only have if the app isn't stripped.
 *
 * @public
 */
export interface InputSwiftHookCollection {
  /**
   * The class, struct or enum to hook, e.g. `MyApp.LoginViewModel`. frooky records every call that runs the code of the type
   * for a method: its own, the closest one that a class inherits, or that of a protocol that it implements, but not the own
   * version of a subclass, see `includeSubclasses`. A protocol, e.g. `CryptoKit.HashFunction`, stands for all types that
   * implement it, and for its own code in an extension.
   */
  swiftType: SwiftTypeName;

  /**
   * Also hook the versions of subclasses that override a method, also of those that load later. Changes nothing for a
   * struct, an enum and a protocol. Default: `false`.
   */
  includeSubclasses?: boolean;

  /** Methods to hook. */
  hooks: InputSwiftHook[];

  /** Settings for all hooks in this collection. */
  settings?: InputIosHookSettings;
}

export function isSwiftHookCollection(hookCollection: object): hookCollection is InputSwiftHookCollection {
  return "swiftType" in hookCollection;
}

export function describeSwiftTarget(swiftType: string, method: string): string {
  return `${swiftType}.${method}`;
}

export function normalizeInputSwiftParams(inputs: InputSwiftParam[], decoderSettings: BaseDecoderSettings): SwiftParamDeclaration[] {
  return inputs.map((input) => {
    const { type, name, settings } = inputValueParts(input);
    const { direction, ...paramSettings } = settings;
    return {
      type,
      ...(name !== undefined && { name }),
      ...(direction !== undefined && { direction }),
      settings: normalizeValueSettings(paramSettings, decoderSettings),
    };
  });
}

// Strip the Mach-O leading `_` so `_$s...` and `$s...` produce the same fingerprint.
function normalizeSwiftMethod(method: string): string {
  const trimmed = method.trim();
  return trimmed.startsWith("_$") ? trimmed.slice(1) : trimmed;
}

export function normalizeSwiftHook(
  swiftType: string,
  inputHook: InputSwiftHook,
  inheritedSettings: FrookySettings,
  includeSubclasses = false,
): SwiftHookDeclaration {
  const { method, params, returns, settings } = toHookDetails<InputSwiftHookDetails>(inputHook, (method) => ({ method }));
  const { hookSettings, decoderSettings } = mergeSettings(inheritedSettings, settings);
  return {
    swiftType,
    // Omit when false so declarations without includeSubclasses keep the same fingerprint.
    ...(includeSubclasses && { includeSubclasses: true }),
    method: normalizeSwiftMethod(method),
    ...(params && { params: normalizeInputSwiftParams(params, decoderSettings) }),
    ...(returns && { returns: normalizeInputMethodReturn(returns, decoderSettings) }),
    hookSettings,
    decoderSettings,
  };
}
