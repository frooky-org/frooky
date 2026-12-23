import type { FrookyMetadata as InputFrookyMetadata } from "./frookyMetadata";
import type { InputJavaHookCollection } from "./inputParsing/inputJavaHookCollection";
import type { InputNativeHookCollection } from "./inputParsing/inputNativeHookCollection";
import type { InputObjcHookCollection } from "./inputParsing/inputObjcHookCollection";
import type { InputSwiftHookCollection } from "./inputParsing/inputSwiftHookCollection";
import type { InputSettings } from "./inputParsing/inputSettings";
import type { InputTypes } from "./inputParsing/inputTypes";

/**
 * Root of a frooky hook file.
 *
 * @public
 */
export interface InputFrookyConfig {
  /**
   * Version of the hook-file format the file is written in. Default: `1`.
   */
  schemaVersion?: 1;

  /**
   * Descriptive information about the hook file.
   */
  metadata?: InputFrookyMetadata;

  /**
   * Default settings for all hooks in this file. Can be overridden per hook collection or hook.
   */
  settings?: InputSettings;

  /**
   * What frooky should know about types, by their name: how all values of a type are shown, e.g.
   * `{ com.example.Session: { decoder: { fields: [token] } } }`, and for native hooks what a type name that frooky doesn't
   * know stands for, e.g. `{ GLfloat: float, "struct point": { fields: [[int, x], [int, y]] } }`. See docs/hook-files.md.
   */
  types?: InputTypes;

  /**
   * Hook collections to install: Java (Android), native (Android and iOS), Objective-C (iOS) and Swift (iOS, preview).
   */
  hookCollections: (InputJavaHookCollection | InputNativeHookCollection | InputObjcHookCollection | InputSwiftHookCollection)[];
}
