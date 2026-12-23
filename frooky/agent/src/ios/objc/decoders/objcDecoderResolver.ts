import type { Decodable } from "../../../shared/decoders/decodable";
import type { DecoderResolver } from "../../../shared/decoders/decoderResolver";
import type { Member } from "../../../shared/decoders/valueReader";
import { nativeDecoder } from "../../../shared/native/decoders/nativeDecoderResolver";
import type { StructLayout } from "../objcTypeEncoding";
import { ObjcTypes, objcValueKind } from "../objcTypes";
import { ObjcUnsupportedDecoder } from "./objcUnsupportedDecoder";

export interface ObjcDecodable extends Decodable {
  // Of a struct that the method takes or returns by value.
  structLayout?: StructLayout;
}

// The code for Swift gives it, as it builds on the one for Objective-C.
export type SwiftFieldsOf = (objcClass: NativePointer, decodable: Decodable) => Member<NativePointer>[];

// An Objective-C hook has the values of a native hook, and objects and structs by value.
export const objcDecoderResolver = (swiftFieldsOf: SwiftFieldsOf = () => []): DecoderResolver<NativePointer> => ({
  resolveDecoder(decodable: ObjcDecodable) {
    const { type, types, structLayout } = decodable;
    if (objcValueKind(type).kind === "unsupported" && !structLayout) return new ObjcUnsupportedDecoder(decodable);
    return nativeDecoder(
      decodable,
      new ObjcTypes(types, structLayout && { type, layout: structLayout }, (objcClass) => swiftFieldsOf(objcClass, decodable)),
    );
  },
});
