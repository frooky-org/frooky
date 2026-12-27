import type { InputStructField } from "../../../../shared/input/inputStructTypes";
import type { NativeRegistry } from "../../../../shared/native/decoders/framework/nativeRegistry";
import { typesOfFunctions } from "../../../../shared/native/knownFunctions";
import type { KnownStruct } from "../../../../shared/native/nativeStructs";
import { IOS_NATIVE_DECODERS } from "./decoders.generated";
import { coreFoundation } from "../helpers/coreFoundation";
import { importedCKindOf } from "../helpers/importedCTypes";
import { KNOWN_FUNCTIONS } from "./iosKnownFunctions.generated";
import { KNOWN_STRUCTS } from "./iosKnownStructs.generated";
import { DARWIN_CONSTANTS } from "./iosSystemConstants.generated";

// Of a C enum or an option set.
function enumType(name: string): string | undefined {
  const kind = importedCKindOf(`__C.${name}`);
  return kind?.includes("int") ? kind : undefined;
}

const structOf = (type: string, names: string): KnownStruct => ({ fields: names.split(" ").map((name): InputStructField => [type, name]) });

// What frooky knows about C on iOS, for native hooks and for the C values of Objective-C hooks. The generated tables come
// from the headers of the SDK: add a struct, a function or a constant to scripts/native_functions/.
export const IOS_NATIVE_REGISTRY: NativeRegistry = {
  types: {
    ...typesOfFunctions(KNOWN_FUNCTIONS),
    // POSIX
    gid_t: "unsigned int",
    id_t: "unsigned int",
    in_addr_t: "unsigned int",
    in_port_t: "unsigned short",
    ino_t: "unsigned long long",
    key_t: "int",
    mode_t: "unsigned short",
    nfds_t: "unsigned int",
    off_t: "long",
    pid_t: "int",
    socklen_t: "unsigned int",
    time_t: "long",
    uid_t: "unsigned int",
    useconds_t: "unsigned int",
    // ICU
    UChar: "char16_t",
    // Foundation, Core Foundation and Core Graphics
    BOOL: "bool", // On arm64.
    Boolean: "bool",
    CFIndex: "long",
    CFTimeInterval: "double",
    CGFloat: "double",
    NSInteger: "long",
    NSStringEncoding: "unsigned long",
    NSTimeInterval: "double",
    NSUInteger: "unsigned long",
    OSStatus: "int32_t",
    SInt8: "int8_t",
    SInt16: "int16_t",
    SInt32: "int32_t",
    SInt64: "int64_t",
    UInt8: "uint8_t",
    UInt16: "uint16_t",
    UInt32: "uint32_t",
    UInt64: "uint64_t",
    UniChar: "char16_t",
    unichar: "char16_t",
    // CommonCrypto
    CC_LONG: "uint32_t",
    // A block, which has no name in C.
    block: "void *",
    // Objective-C methods pass these by value. Their type encodings have the types of the fields, but not the names.
    CATransform3D: "struct CATransform3D",
    CGAffineTransform: "struct CGAffineTransform",
    CGPoint: "struct CGPoint",
    CGRect: "struct CGRect",
    CGSize: "struct CGSize",
    CGVector: "struct CGVector",
    CLLocationCoordinate2D: "struct CLLocationCoordinate2D",
    NSDirectionalEdgeInsets: "struct NSDirectionalEdgeInsets",
    NSRange: "struct _NSRange",
    UIEdgeInsets: "struct UIEdgeInsets",
    UIOffset: "struct UIOffset",
    "struct CATransform3D": structOf("CGFloat", "m11 m12 m13 m14 m21 m22 m23 m24 m31 m32 m33 m34 m41 m42 m43 m44"),
    "struct CGAffineTransform": structOf("CGFloat", "a b c d tx ty"),
    "struct CGPoint": structOf("CGFloat", "x y"),
    "struct CGRect": {
      fields: [
        ["CGPoint", "origin"],
        ["CGSize", "size"],
      ],
    },
    "struct CGSize": structOf("CGFloat", "width height"),
    "struct CGVector": structOf("CGFloat", "dx dy"),
    "struct CLLocationCoordinate2D": structOf("double", "latitude longitude"),
    "struct NSDirectionalEdgeInsets": structOf("CGFloat", "top leading bottom trailing"),
    "struct UIEdgeInsets": structOf("CGFloat", "top left bottom right"),
    "struct UIOffset": structOf("CGFloat", "horizontal vertical"),
    "struct _NSRange": structOf("NSUInteger", "location length"),
    ...KNOWN_STRUCTS[Process.arch],
  },
  enumType,
  objects: coreFoundation,
  decoders: IOS_NATIVE_DECODERS,
  functions: KNOWN_FUNCTIONS,
  constants: DARWIN_CONSTANTS[Process.arch],
};
