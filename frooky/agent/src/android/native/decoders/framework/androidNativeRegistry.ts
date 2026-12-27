import type { NativeRegistry } from "../../../../shared/native/decoders/framework/nativeRegistry";
import { typesOfFunctions } from "../../../../shared/native/knownFunctions";
import { ANDROID_NATIVE_DECODERS } from "./decoders.generated";
import { KNOWN_FUNCTIONS } from "./androidKnownFunctions.generated";
import { KNOWN_STRUCTS } from "./androidKnownStructs.generated";
import { LINUX_CONSTANTS } from "./androidSystemConstants.generated";
import { jniReferences } from "../helpers/jniReferences";

// What frooky knows about C on Android. The generated tables come from the headers of the NDK: add a struct, a function or a
// constant to scripts/native_functions/.
export const ANDROID_NATIVE_REGISTRY: NativeRegistry = {
  types: {
    ...typesOfFunctions(KNOWN_FUNCTIONS),
    // POSIX
    gid_t: "unsigned int",
    id_t: "unsigned int",
    in_addr_t: "unsigned int",
    in_port_t: "unsigned short",
    ino_t: "unsigned long long",
    key_t: "int",
    mode_t: "unsigned int",
    nfds_t: "unsigned int",
    off_t: "long",
    pid_t: "int",
    socklen_t: "unsigned int",
    time_t: "long",
    uid_t: "unsigned int",
    useconds_t: "unsigned int",
    // ICU
    UChar: "char16_t",
    // jni.h
    jboolean: "bool",
    jbyte: "int8_t",
    jchar: "char16_t",
    jdouble: "double",
    jfieldID: "struct _jfieldID *",
    jfloat: "float",
    jint: "int32_t",
    jlong: "int64_t",
    jmethodID: "struct _jmethodID *",
    jshort: "int16_t",
    jsize: "jint",
    ...KNOWN_STRUCTS[Process.arch],
  },
  objects: jniReferences([
    ...["jobject", "jclass", "jstring", "jthrowable", "jweak", "jarray", "jobjectArray"],
    ...["jbooleanArray", "jbyteArray", "jcharArray", "jshortArray", "jintArray", "jlongArray", "jfloatArray", "jdoubleArray"],
  ]),
  decoders: ANDROID_NATIVE_DECODERS,
  functions: KNOWN_FUNCTIONS,
  constants: LINUX_CONSTANTS[Process.arch],
};
