import type { CodeDecoder, Value } from "../../../shared/decoders/codeDecoder";
import { isMainThread } from "../../../shared/jsThread";

// The object itself also gets these while one of the getters runs, from UIKit or from isAvailable().
const CALLED_TOO = ["isSecureTextEntry", "forwardingTargetForSelector:", "respondsToSelector:"];

// A text field or a text view by these getters. UIKit only allows them on the main thread, so the next decoder shows the object
// on any other one.
export const textInput = (...getters: string[]): CodeDecoder => ({
  decode: (input: Value) => (isMainThread() ? Object.fromEntries(getters.map((getter) => [getter, input.call(getter)])) : undefined),
  calls: [...getters, ...CALLED_TOO],
});
