import type { FrookyMetadata as InputFrookyMetadata } from "./frookyMetadata";
import type { InputJavaHookCollection } from "./inputParsing/inputJavaHookCollection";
import type { InputNativeHookCollection } from "./inputParsing/inputNativeHookCollection";
import type { InputObjcHookCollection } from "./inputParsing/inputObjcHookCollection";
import type { InputSwiftHookCollection } from "./inputParsing/inputSwiftHookCollection";
import type { InputSettings } from "./inputParsing/inputSettings";
import type { InputTypeDefinitions } from "./inputParsing/inputStructTypes";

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
   * Native hooks: what type names that frooky doesn't know stand for. A C type is like a `typedef` in C, e.g.
   * `{ GLfloat: float, GLenum: unsigned int, MyHandle: void * }`: events show the name, and the value is read as the
   * type it stands for, also in pointers such as `GLfloat *`. A struct has its `fields`, e.g.
   * `{ "struct point": { fields: [[int, x], [int, y]] } }`, or is written as in C, e.g.
   * `{ "struct point": "struct point { int x; int y; };" }`, and a pointer to it is decoded as an object of its fields.
   */
  types?: InputTypeDefinitions;

  /**
   * Hook collections to install: Java (Android), native (Android and iOS), Objective-C and Swift (iOS, preview).
   */
  hookCollections: (InputJavaHookCollection | InputNativeHookCollection | InputObjcHookCollection | InputSwiftHookCollection)[];
}
