import type { SystemConstants } from "../../../decoders/framework/constantNames";
import type { DecodedErrno } from "../../../decoders/framework/decodedValue";
import { logger } from "../../../logger";
import { parseNativeFridaType } from "./nativeFridaType";

let strerror: NativeFunction<NativePointer, [number]> | null = null;

function errnoMessage(errno: number): string | null {
  try {
    strerror ??= new NativeFunction(Module.getGlobalExportByName("strerror"), "pointer", ["int"]);
    return strerror(errno).readUtf8String();
  } catch (e) {
    logger.debug(`strerror(${errno}) failed: ${e}`);
    return null;
  }
}

const TYPES_64_BIT = new Set(["int64", "uint64", "long", "ulong", "size_t", "ssize_t"]);
// The return register of these types doesn't hold their value.
const TYPES_WITHOUT_ERROR = new Set(["void", "float", "double"]);

export function canReportErrno(returnType: string): boolean {
  const type = parseNativeFridaType(returnType);
  return typeof type !== "string" || !TYPES_WITHOUT_ERROR.has(type);
}

export type ErrnoReader = (returnValue: NativePointer, errno: number) => DecodedErrno | null;

// A function only sets errno if it returns an error: -1 in the size of its return type, or NULL for a pointer.
export function errnoReader(returnType: string, constants?: SystemConstants): ErrnoReader {
  const fridaType = parseNativeFridaType(returnType);
  const isPointer = returnType.includes("*");
  if (!canReportErrno(returnType)) return () => null;
  const is64Bit = Process.pointerSize === 8 && (isPointer || (typeof fridaType === "string" && TYPES_64_BIT.has(fridaType)));
  const minusOne = ptr(is64Bit ? "0xffffffffffffffff" : "0xffffffff");
  return (returnValue, errno) => {
    const failed = returnValue.and(minusOne).equals(minusOne) || (isPointer && returnValue.isNull());
    return failed ? { number: errno, name: constants?.errnoNames[errno] ?? null, message: errnoMessage(errno) } : null;
  };
}
