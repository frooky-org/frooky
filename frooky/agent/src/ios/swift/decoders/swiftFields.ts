import type { Decodable } from "../../../shared/decoders/decodable";
import { DecoderLookup } from "../../../shared/decoders/decoderLookup";
import type { Member } from "../../../shared/decoders/valueReader";
import { Placeholder } from "../../../shared/decoders/valueReader";
import { logger } from "../../../shared/logger";
import { nativeLookup } from "../../../shared/native/decoders/nativeDecoderResolver";
import { errorMessage } from "../../../shared/utils";
import { ObjcTypes } from "../../objc/objcTypes";
import { SwiftReader, valueOfField } from "./swiftReader";
import { swiftRegistry } from "./swiftRegistry";
import { addressOfInstance } from "./swiftValues";
import { baseTypeOf, isClassType, isObjcClassName, storedFieldsOfClass } from "./swiftValueTypes";

// An object of one language can have fields of the other one, so each language reads its own fields in both kinds of hooks.

export const swiftReader = (decodable: Decodable): SwiftReader => new SwiftReader((type) => objcFieldsOf(type, decodable));

// The fields of an Objective-C object, by the type that typeOfObject() gives, for a Swift hook.
function objcFieldsOf(type: string, decodable: Decodable): Member<any>[] {
  const lookup = nativeLookup(decodable, new ObjcTypes(decodable.types, undefined, (objcClass) => swiftFieldsOf(objcClass, decodable)));
  return lookup.reader.fields(type).map((field) => ({ lookup, ...field }));
}

const isObjectType = (type: string): boolean => isClassType(baseTypeOf(type)) || isObjcClassName(baseTypeOf(type));

// The fields that a class of an Objective-C object declares in Swift, for an Objective-C hook. An object in one of them is
// shown as in any other place of the hook, and the rest as in a Swift hook.
export function swiftFieldsOf(objcClass: NativePointer, decodable: Decodable): Member<NativePointer>[] {
  try {
    const lookup = new DecoderLookup(decodable, swiftReader(decodable), swiftRegistry);
    return storedFieldsOfClass(objcClass).map((field) => {
      const { name, type } = field;
      const read = (object: NativePointer) => valueOfField(field, object) as NativePointer | Placeholder | null;
      if (!isObjectType(type)) return { name, type, lookup, read };
      return {
        name,
        type: "id",
        read: (object) => {
          const value = read(object);
          return value === null || value instanceof Placeholder ? (value ?? NULL) : addressOfInstance(value);
        },
      };
    });
  } catch (e) {
    // E.g. in an app that is built without the names of its fields.
    logger.debug(`The Swift fields of ${objcClass} can't be read: ${errorMessage(e)}`);
    return [];
  }
}
