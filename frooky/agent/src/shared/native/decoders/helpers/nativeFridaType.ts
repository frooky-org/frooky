const FRIDA_FUNDAMENTAL_TYPES = [
  "void",
  "bool",
  "char",
  "uchar",
  "int8",
  "uint8",
  "int16",
  "uint16",
  "int32",
  "uint32",
  "int",
  "uint",
  "int64",
  "uint64",
  "long",
  "ulong",
  "size_t",
  "ssize_t",
  "float",
  "double",
] as const;

// The types of C itself. The registry of the platform has other names, e.g. those of POSIX.
const FRIDA_FUNDAMENTAL_TYPE_ALIASES: Record<string, FridaFundamentalType> = Object.fromEntries(
  [
    ["void", ["void"]],
    ["bool", ["bool", "_Bool", "boolean"]],
    ["char", ["char"]],
    ["uchar", ["uchar", "unsigned char"]],
    ["int8", ["int8", "int8_t", "schar", "signed char"]],
    ["uint8", ["uint8", "uint8_t"]],
    ["int16", ["int16", "int16_t", "short", "signed short", "short int", "signed short int"]],
    ["uint16", ["uint16", "uint16_t", "ushort", "unsigned short", "unsigned short int", "char16_t"]],
    ["int32", ["int32", "int32_t"]],
    ["uint32", ["uint32", "uint32_t"]],
    ["int", ["int", "signed", "signed int"]],
    ["uint", ["uint", "unsigned", "unsigned int"]],
    ["int64", ["int64", "int64_t", "long long", "signed long long", "long long int", "llong"]],
    ["uint64", ["uint64", "uint64_t", "unsigned long long", "unsigned long long int", "ullong"]],
    ["long", ["long", "signed long", "long int", "intptr_t", "ptrdiff_t"]],
    ["ulong", ["ulong", "unsigned long", "unsigned long int", "uintptr_t"]],
    ["size_t", ["size_t"]],
    ["ssize_t", ["ssize_t"]],
    ["float", ["float"]],
    ["double", ["double"]],
  ].flatMap(([fridaType, aliases]) => (aliases as string[]).map((alias) => [alias.toLowerCase(), fridaType as FridaFundamentalType])),
);

function createPointerType(normalizedType: string): FridaReferenceType | undefined {
  const starIndex = normalizedType.indexOf("*");
  const baseType = normalizedType.slice(0, starIndex).trim();
  const depth = normalizedType.length - starIndex;

  const pointee = FRIDA_FUNDAMENTAL_TYPE_ALIASES[baseType];
  if (!pointee) {
    return undefined;
  }

  return { pointee, depth };
}

// Plain `char` is unsigned in the ABI of Linux on arm64, i.e. on Android devices, and signed on x86_64 and Apple's
// platforms.
export function plainCharType(platform: string = Process.platform, arch: string = Process.arch): "char" | "uchar" {
  return platform === "linux" && arch === "arm64" ? "uchar" : "char";
}

// The sign of a plain `char` depends on the platform, see plainCharType().
export function basicType(name: string): FridaFundamentalType | undefined {
  return FRIDA_FUNDAMENTAL_TYPE_ALIASES[name.toLowerCase()];
}

// Maps a C type without qualifiers to a Frida NativeFunction type (https://frida.re/docs/javascript-api/#nativefunction).
export function parseNativeFridaType(type: string): FridaFundamentalType | FridaReferenceType | undefined {
  const normalized = type
    .toLowerCase()
    // Array parameters decay to pointers (e.g. char *[] -> char **).
    .replace(/\s*\[\s*\d*\s*\]/g, "*")
    .replace(/\s*\*\s*/g, "*")
    .replace(/\s+/g, " ")
    .trim();

  if (normalized.endsWith("*")) {
    return createPointerType(normalized);
  }
  return normalized === "char" ? plainCharType() : FRIDA_FUNDAMENTAL_TYPE_ALIASES[normalized];
}

// frooky only supports 64-bit processes. A `void *` counts in bytes.
export const FUNDAMENTAL_TYPE_SIZES: Record<(typeof FRIDA_FUNDAMENTAL_TYPES)[number], number> = {
  ...{ void: 1, bool: 1, char: 1, uchar: 1, int8: 1, uint8: 1 },
  ...{ int16: 2, uint16: 2 },
  ...{ int: 4, uint: 4, int32: 4, uint32: 4, float: 4 },
  ...{ long: 8, ulong: 8, size_t: 8, ssize_t: 8, int64: 8, uint64: 8, double: 8 },
};

export type FridaFundamentalType = (typeof FRIDA_FUNDAMENTAL_TYPES)[number];

export type FridaReferenceType = { pointee: FridaFundamentalType; depth: number };
