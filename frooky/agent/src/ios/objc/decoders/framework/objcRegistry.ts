import { withDecoders } from "../../../../shared/decoders/framework/decoderChoice";
import type { KnownType } from "../../../../shared/decoders/framework/decoderTypes";
import { CERTIFICATE, certificateBytes } from "../helpers/certificates";
import {
  absoluteString,
  bitCountOfNumber,
  bitsOfNumber,
  booleanOf,
  booleanText,
  dataBytes,
  dataText,
  elementsByIndex,
  elementsOfSet,
  entries,
  isoTime,
  numberOf,
  readString,
  utf8Bytes,
} from "../helpers/objcValues";
import { OBJC_DECODERS } from "./decoders.generated";

// The classes of Apple's frameworks that frooky knows. An object without an entry is decoded by the rules in
// objcDecodingRules.ts: by a `-description` of its own, or by its fields. An entry has the settings of `types` in a hook file and
// the functions that read an object. A class that needs more code has a decoder of its own, which names it in `types`. An entry
// also applies to the subclasses, which are shown under its name, and the closest one wins, for the decoder, each setting and
// each function on its own.
export const OBJC_REGISTRY: Readonly<Record<string, KnownType<NativePointer>>> = withDecoders(
  {
    NSString: { decoder: "string", isText: true, text: readString, bytes: utf8Bytes },
    NSData: { decoder: "bytes", bytes: dataBytes, text: dataText },
    NSNumber: { decoder: "primitive", number: numberOf, bits: bitsOfNumber, bitCount: bitCountOfNumber },
    // The class of YES and NO.
    __NSCFBoolean: { decoder: "primitive", number: booleanOf, text: booleanText },
    // Its text keeps the digits that a double can't hold.
    NSDecimalNumber: { decoder: "string" },
    NSURL: { decoder: "string", text: absoluteString },
    NSDate: { decoder: "string", text: isoTime },
    NSNull: { decoder: "reference", reference: () => null },
    NSArray: { decoder: "elements", list: elementsByIndex },
    NSOrderedSet: { decoder: "elements", list: elementsByIndex },
    NSSet: { decoder: "elements", list: elementsOfSet },
    NSDictionary: { decoder: "elements", map: entries },
    [CERTIFICATE]: { bytes: certificateBytes },
  },
  OBJC_DECODERS,
);
