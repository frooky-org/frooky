import type { DecodedException } from "../decoders/framework/decodedValue";

// What a C++ exception says. The layouts are the same in every C++ runtime:
// https://itanium-cxx-abi.github.io/cxx-abi/abi.html#rtti-layout and https://itanium-cxx-abi.github.io/cxx-abi/abi-eh.html#cxx-data

const NAME_OFFSET = Process.pointerSize;
const BASE_OFFSET = 2 * Process.pointerSize;
// After the two destructors.
const WHAT_OFFSET = 2 * Process.pointerSize;
const STD_EXCEPTION = "St9exception";
// The kinds of type information have their tables of functions next to each other in the C++ runtime.
const MAX_DISTANCE = 4096;
// iOS sets the highest bit of a name that another library can have too.
const NAME_MASK = ptr("0x7fffffffffffffff");

const readTable = (object: NativePointer): NativePointer => object.readPointer().strip();
const mangledName = (typeInfo: NativePointer): string | null => typeInfo.add(NAME_OFFSET).readPointer().and(NAME_MASK).readUtf8String();

// Undefined for a class without exactly one base class.
function baseOf(typeInfo: NativePointer): NativePointer | undefined {
  try {
    const base = typeInfo.add(BASE_OFFSET).readPointer().strip();
    const [table, own] = [readTable(base), readTable(typeInfo)];
    return table.compare(own.sub(MAX_DISTANCE)) > 0 && table.compare(own.add(MAX_DISTANCE)) < 0 ? base : undefined;
  } catch {
    return undefined;
  }
}

function isStdException(typeInfo: NativePointer): boolean {
  for (let type: NativePointer | undefined = typeInfo; type; type = baseOf(type)) if (mangledName(type) === STD_EXCEPTION) return true;
  return false;
}

let free: ((memory: NativePointer) => void) | undefined;
let demangle: ((name: NativePointer, buffer: NativePointer, length: NativePointer, status: NativePointer) => NativePointer) | null | undefined;

function readableName(typeInfo: NativePointer): string {
  const mangled = mangledName(typeInfo)!;
  if (demangle === undefined) {
    const address = Module.findGlobalExportByName("__cxa_demangle");
    demangle = address && new NativeFunction(address, "pointer", ["pointer", "pointer", "pointer", "pointer"]);
  }
  const readable = demangle?.(Memory.allocUtf8String(mangled), NULL, NULL, NULL);
  if (!readable || readable.isNull()) return mangled;
  const name = readable.readUtf8String()!;
  free ??= new NativeFunction(Module.getGlobalExportByName("free"), "void", ["pointer"]);
  free(readable);
  return name;
}

export function cppException(thrown: NativePointer, typeInfo: NativePointer): DecodedException {
  const type = readableName(typeInfo);
  if (!isStdException(typeInfo)) return { type };
  const what = new NativeFunction(readTable(thrown).add(WHAT_OFFSET).readPointer(), "pointer", ["pointer"]);
  return { type, value: what(thrown).readUtf8String() ?? undefined };
}

// The first word of an _Unwind_Exception, which is part of a __cxa_exception: "CLNGC++" of LLVM or "GNUCC++".
const EXCEPTION_CLASSES = [uint64("0x434c4e47432b2b00"), uint64("0x474e5543432b2b00")];
const TYPE_INFO_OFFSET = -80;
const THROWN_OFFSET = 32;
const MIN_ADDRESS = 0x10000;
const MAX_STACK_BYTES = 64 * 1024;

const isException = (address: NativePointer): boolean => {
  try {
    const exceptionClass = address.readU64();
    return EXCEPTION_CLASSES.some((other) => exceptionClass.equals(other));
  } catch {
    return false;
  }
};

// The exception that an unwinder with its frames between these two stack pointers is raising. Undefined if it only reads the
// stack, e.g. for a backtrace.
export function cppExceptionOnStack(from: NativePointer, to: NativePointer): DecodedException | undefined {
  const size = Math.min(Number(to.sub(from)) & ~7, MAX_STACK_BYTES);
  const seen = new Set<string>();
  for (let offset = 0; offset < size; offset += Process.pointerSize) {
    const address = from.add(offset).readPointer();
    // It is aligned to 16 bytes and on the heap.
    if (!address.and(15).isNull() || address.compare(MIN_ADDRESS) < 0 || (address.compare(from) >= 0 && address.compare(to) < 0)) continue;
    const key = address.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    if (isException(address)) return cppException(address.add(THROWN_OFFSET), address.add(TYPE_INFO_OFFSET).readPointer());
  }
  return undefined;
}
