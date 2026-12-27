import { BaseDecoder } from "../../../shared/decoders/baseDecoder";
import type { SwiftHookValue } from "./helpers/swiftValues";

// A decoder for types of Swift. What decode() gets depends on the type: a number, a String and a small struct are values of
// TypeScript, an instance of a class is a pointer or an object of the bridge. toFields() works for all of them.
export abstract class SwiftDecoder extends BaseDecoder<SwiftHookValue> {}
