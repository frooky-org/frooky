import type { TypeEntry } from "../../../shared/decoders/decoderTypes";
import { certificate, certificateBytes } from "../../native/decoders/certificateDecoder";
import { textInput } from "./objcTextInputDecoder";
import {
  absoluteString,
  bitsOfNumber,
  booleanOf,
  dataBytes,
  elementsByIndex,
  elementsOfSet,
  entries,
  isoTime,
  numberOf,
  stringText,
  utf8Bytes,
} from "./helpers/objcValues";

// The classes of Apple's frameworks that frooky knows. An object without an entry is shown by the rules in
// objcDecodingRules.ts: by a `-description` of its own, or by its fields. An entry has the settings of `types` in a hook file,
// and the functions that get the data for the decoder. It also applies to the subclasses, which are shown under its name, and
// the closest one wins.
export const OBJC_REGISTRY: { types: Readonly<Record<string, TypeEntry<NativePointer>>> } = {
  types: {
    NSString: { decoder: "string", text: stringText, bytes: utf8Bytes },
    // The decoder `string` shows its bytes, not its `-description`.
    NSData: { decoder: "bytes", bytes: dataBytes, text: undefined },
    NSNumber: { decoder: "number", number: numberOf, bits: bitsOfNumber },
    // The class of YES and NO.
    __NSCFBoolean: { decoder: "number", number: booleanOf },
    // Its text keeps the digits that a double can't hold.
    NSDecimalNumber: { decoder: "string" },
    NSURL: { decoder: "string", text: absoluteString },
    NSDate: { decoder: "string", text: isoTime },
    NSNull: { decoder: "reference", reference: () => null },
    NSArray: { decoder: "elements", list: elementsByIndex },
    NSOrderedSet: { decoder: "elements", list: elementsByIndex },
    NSSet: { decoder: "elements", list: elementsOfSet },
    NSDictionary: { decoder: "elements", map: entries },
    SecCertificateRef: { decoder: { certificate }, bytes: certificateBytes },
    // Their `-description` has only the first and the last character of the text.
    UITextField: { decoder: { textInput: textInput("text", "placeholder", "accessibilityIdentifier", "isSecureTextEntry") } },
    UITextView: { decoder: { textInput: textInput("text", "accessibilityIdentifier", "isSecureTextEntry") } },
  },
};
