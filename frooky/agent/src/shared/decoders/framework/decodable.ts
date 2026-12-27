import type { DecoderSettings } from "../../frookySettings";
import type { InputTypeDefinitions } from "../../input/inputStructTypes";
import type { SettingsOrigin, SettingsByType } from "./decoderTypes";

/**
 * A typed value that can be decoded.
 *
 * @public
 */
export interface Decodable {
  /** Declared type, e.g. `int`, `java.lang.String`, `[B` or `char *`. */
  type: string;

  /** Name shown for the value in events. */
  name?: string;

  /** Where the `decoder` of `settings` comes from: `registry` for a value of a known C function, or for a returned `this` in Java. Set by frooky. Default: `hookFile`. */
  origin?: SettingsOrigin;

  /** Native hooks: the C type that `types` of the hook file gives for `type`. */
  cType?: string;

  /** Native and Objective-C hooks: the definitions of `types` that the struct named by `type` and its fields use. Set by frooky. */
  types?: InputTypeDefinitions;

  /** The settings that `types` of the hook file gives for types. Set by frooky. */
  settingsByType?: SettingsByType;

  /** Java class that declares the hooked method. Set by frooky; not needed in hook files. */
  declaringClass?: string;

  /** Decoder settings for this value. */
  settings: DecoderSettings;
}

/**
 * When a parameter is decoded: on entry (`"in"`), on return (`"out"`), or both (`"inout"`).
 *
 * @public
 */
export type Direction = "in" | "out" | "inout";

/**
 * A parameter of a function or method.
 *
 * @public
 */
export interface Param extends Decodable {
  /**
   * When the parameter is decoded. Default: `"in"`.
   */
  direction: Direction;
}

/**
 * The return value of a function or method.
 *
 * @public
 */
export interface RetType extends Decodable {
  /** Whether a native hook adds the `errno` of a call that failed. */
  errno?: boolean;
}
