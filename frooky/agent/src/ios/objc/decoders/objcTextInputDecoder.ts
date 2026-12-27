import type ObjC from "frida-objc-bridge";
import { isMainThread } from "../../../shared/jsThread";
import { ObjcDecoder } from "./objcDecoder";

// The object itself also gets these while one of the getters runs, from UIKit or from isAvailable().
const CALLED_TOO = ["isSecureTextEntry", "forwardingTargetForSelector:", "respondsToSelector:"];
const TEXT_FIELD = ["text", "placeholder", "accessibilityIdentifier", "isSecureTextEntry"];
const TEXT_VIEW = ["text", "accessibilityIdentifier", "isSecureTextEntry"];

// Its `-description` has only the first and the last character of the text. UIKit only allows the getters on the main thread, so
// the next decoder decodes the object on any other one.
export class TextFieldDecoder extends ObjcDecoder {
  static override readonly types = ["UITextField"];
  static override readonly calls = [...TEXT_FIELD, ...CALLED_TOO];

  decode(textField: ObjC.Object): unknown {
    return isMainThread() ? this.callMethods(textField, ...TEXT_FIELD) : undefined;
  }
}

export class TextViewDecoder extends ObjcDecoder {
  static override readonly types = ["UITextView"];
  static override readonly calls = [...TEXT_VIEW, ...CALLED_TOO];

  decode(textView: ObjC.Object): unknown {
    return isMainThread() ? this.callMethods(textView, ...TEXT_VIEW) : undefined;
  }
}
