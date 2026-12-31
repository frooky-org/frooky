import type { FrookySettings, ObjcDecoderName, WithoutBareConstants } from "../frookySettings";
import type { ObjcHookDeclaration } from "../hook/hookDeclaration";
import type { InputParam, ObjcValueType } from "./inputDecodableTypes";
import { normalizeInputParams, normalizeInputMethodReturn } from "./inputDecodableTypes";
import type { InputMethodReturn, InputObjcDecoder, InputIosHookSettings } from "./inputSettings";
import { mergeSettings, toHookDetails } from "./inputSettings";

/**
 * An Objective-C method: `-` for an instance method or `+` for a class method, then its selector, e.g.
 * `-setObject:forKey:` or `+URLWithString:`. Without `-` or `+`, both the instance and the class method with the
 * selector are hooked. A `*` matches any characters of the selector, e.g. `-init*`, also of inherited methods, but not
 * of those of `NSObject` or of private ones (`_...`) of a superclass. Quote it in YAML, as a selector that ends with `:`
 * is YAML syntax.
 *
 * @pattern ^\s*(?:[-+]\s*)?[A-Za-z_*][A-Za-z0-9_:*]*$
 * @public
 */
export type ObjcMethodName = string;

/**
 * Detailed declaration of an Objective-C method hook.
 *
 * @public
 */
export interface InputObjcHookDetails {
  /** The method, e.g. `-setObject:forKey:` or `+URLWithString:`. */
  method: ObjcMethodName;

  /**
   * Parameters of the method, in order, without the implicit `self` and `_cmd`. Without them, the parameter types are
   * read from the method's type encoding. Declared parameters name the values and set their decoders; there must be
   * one per argument of the method.
   */
  params?: InputParam<ObjcValueType, InputObjcDecoder>[];

  /**
   * How the return value is decoded. The return type is read from the method's type encoding; no type is
   * declared.
   */
  returns?: InputMethodReturn<InputObjcDecoder<WithoutBareConstants<ObjcDecoderName>>>;

  /** Settings for this method. Override the collection's settings. */
  settings?: InputIosHookSettings;
}

/**
 * An Objective-C method hook: a method, a `[method, settings]` tuple, or a detailed declaration.
 *
 * @public
 */
export type InputObjcHook = ObjcMethodName | [ObjcMethodName, InputIosHookSettings] | InputObjcHookDetails;

/**
 * Collection of hooks on methods of one Objective-C class or protocol.
 *
 * @public
 */
export interface InputObjcHookCollection {
  /**
   * Name of a class, e.g. `NSUserDefaults`. frooky records every call that runs the code of the class for a method, its
   * own or the closest one that it inherits, but not the own version of a subclass, see `includeSubclasses`. A protocol, e.g.
   * `NSURLSessionDelegate`, stands for all classes that implement it, and an abstract class of Apple, e.g. `NSData`, whose
   * objects are always of a private subclass, for all classes below it. A `*` matches any characters, e.g. `NSURL*` hooks
   * every class whose name starts with `NSURL`, also classes that load later, but no protocols.
   *
   * @pattern ^[A-Za-z_*][A-Za-z0-9_.*]*$
   */
  objcClass: string;

  /**
   * Also hook the versions of subclasses that override a method, also of those that load later, e.g. the own
   * `-viewDidLoad` of every view controller of an app, with `UIViewController`. Changes nothing for a protocol and for an
   * abstract class of Apple that frooky recognizes, e.g. `NSData`. Others need it, e.g. `UIPasteboard`, whose objects are of
   * a private subclass. Default: `false`.
   */
  includeSubclasses?: boolean;

  /** Methods to hook. */
  hooks: InputObjcHook[];

  /** Settings for all hooks in this collection. */
  settings?: InputIosHookSettings;
}

export function isObjcHookCollection(hookCollection: object): hookCollection is InputObjcHookCollection {
  return "objcClass" in hookCollection;
}

export function parseObjcMethodName(method: string): { kind?: "-" | "+"; selector: string } {
  const [, kind, selector] = /^\s*([-+])?\s*(.*?)\s*$/.exec(method)!;
  return kind ? { kind: kind as "-" | "+", selector } : { selector };
}

export function describeObjcTarget(objcClass: string, method: string): string {
  const { kind, selector } = parseObjcMethodName(method);
  return `${kind ?? "±"}[${objcClass} ${selector}]`;
}

export function normalizeObjcHook(
  objcClass: string,
  inputHook: InputObjcHook,
  inheritedSettings: FrookySettings,
  includeSubclasses = false,
): ObjcHookDeclaration {
  const { method, params, returns, settings } = toHookDetails<InputObjcHookDetails>(inputHook, (method) => ({ method }));
  const { hookSettings, decoderSettings } = mergeSettings(inheritedSettings, settings);
  const { kind, selector } = parseObjcMethodName(method);
  return {
    objcClass,
    // Omit when false so declarations without includeSubclasses keep the same fingerprint.
    ...(includeSubclasses && { includeSubclasses: true }),
    // Without whitespace, so spacing differences produce the same fingerprint.
    method: `${kind ?? ""}${selector}`,
    ...(params && { params: normalizeInputParams(params, decoderSettings) }),
    ...(returns && { returns: normalizeInputMethodReturn(returns, decoderSettings) }),
    hookSettings,
    decoderSettings,
  };
}
