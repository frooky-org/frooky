import type { DecoderArgValues } from "../../decoders/decoderArgs";
import { logger } from "../../logger";
import { CURRENT_PLATFORM } from "../../platform";
import type { InputParamSettings } from "../../inputParsing/inputSettings";
import { normalizeValueSettings } from "../../inputParsing/inputSettings";
import type { DecoderChoice, Slice } from "../../frookySettings";
import type { InputTypes } from "../../inputParsing/inputTypes";
import { readTypes } from "../../inputParsing/inputTypes";
import type { NativeRegistry } from "./nativeRegistry";
import { EMPTY_NATIVE_REGISTRY } from "./nativeRegistry";
import type { DecodedValue } from "../../decoders/decodedValue";
import type { Decoder } from "../../decoders/baseDecoder";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../defaultValues";
import { withTypes, usableTypes } from "../hookFileTypes";
import { NativeDecoderResolver } from "./nativeDecoderResolver";
import type { SystemConstants } from "../../decoders/constantNames";

const onAndroid = CURRENT_PLATFORM === "android";

// sa_family: a u16 on Linux; on Darwin a u8 after `sa_len`, the u8 length of the address
function writeSockaddrFamily(address: NativePointer, family: number, length: number): void {
  if (CURRENT_PLATFORM === "android") {
    address.writeU16(family);
  } else {
    address.writeU8(length);
    address.add(1).writeU8(family);
  }
}

// Frida frees memory of its own once JavaScript no longer has its address, also if other memory has it.
const allocated: NativePointer[] = [];

function alloc(size: number): NativePointer {
  const memory = Memory.alloc(size);
  allocated.push(memory);
  return memory;
}

type TestSettings = InputParamSettings<DecoderChoice> & { name?: string; types?: InputTypes; registry?: NativeRegistry };

function decoderOf(type: string, { name, types, registry = EMPTY_NATIVE_REGISTRY, ...settings }: TestSettings = {}): Decoder<NativePointer> {
  const declared = { type, name, settings: normalizeValueSettings(settings, DEFAULT_BASE_DECODER_SETTINGS) };
  const { returns } = withTypes({ returns: declared }, registry, usableTypes(readTypes(types), registry));
  return new NativeDecoderResolver(returns, registry).resolveDecoder();
}

function decode(type: string, value: NativePointer, settings?: TestSettings): DecodedValue {
  return decoderOf(type, settings).decode(value);
}

function intsAt(...values: number[]): NativePointer {
  const memory = alloc(values.length * 4);
  values.forEach((value, i) => memory.add(i * 4).writeS32(value));
  return memory;
}

// A negative int as a register has it, i.e. with 64 bits.
const negative = (value: number): NativePointer => ptr(int64(value).toString());

function pointersAt(...values: NativePointer[]): NativePointer {
  const memory = alloc(values.length * Process.pointerSize);
  values.forEach((value, i) => memory.add(i * Process.pointerSize).writePointer(value));
  return memory;
}

const registryWith = (parts: Partial<NativeRegistry>): NativeRegistry => ({ ...EMPTY_NATIVE_REGISTRY, ...parts });

// With constants that are the same on both platforms.
const TEST_REGISTRY = registryWith({
  constants: {
    presets: {
      socketDomain: { constants: { AF_UNIX: 1, AF_INET: 2 } },
      socketType: { constants: {}, enumConstants: { SOCK_STREAM: 1, SOCK_DGRAM: 2 } },
    } as unknown as SystemConstants["presets"],
    errnoNames: { 2: "ENOENT", 12: "ENOMEM", 13: "EACCES" },
  },
});

function text(value: string): NativePointer {
  const memory = Memory.allocUtf8String(value);
  allocated.push(memory);
  return memory;
}

// The code units of UTF-16, without a 0 at the end.
function utf16At(value: string): NativePointer {
  const memory = alloc(value.length * 2 + 2);
  for (let i = 0; i < value.length; i++) memory.add(i * 2).writeU16(value.charCodeAt(i));
  return memory;
}

// Without the declared type and the name.
function valueOf(type: string, value: NativePointer, settings: TestSettings = {}, slice?: DecoderArgValues): any {
  return decode(type, value, slice ? { ...settings, slice: slice as Slice } : settings).value;
}

describe("decoder: constant", () => {
  const constant = { MODE_A: 1, MODE_B: 2, ERROR: -1 };

  it("shows the name of a value, or a value without a name as it is", () => {
    expect(valueOf("int", ptr(2), { decoder: { constant } })).toBe("MODE_B");
    expect(valueOf("int", negative(-1), { decoder: { constant } })).toBe("ERROR");
    expect(valueOf("int", ptr(7), { decoder: { constant } })).toBe(7);
    expect(valueOf("SomeEnum", negative(-1), { decoder: { constant } })).toBe("ERROR");
  });

  it("takes 64-bit values", () => {
    expect(valueOf("long", ptr(2), { decoder: { constant } })).toBe("MODE_B");
    expect(valueOf("long", negative(-1), { decoder: { constant } })).toBe("ERROR");
    for (const type of ["long", "size_t", "int64_t", "uint64_t"])
      expect([type, valueOf(type, ptr(12), { decoder: { constant } })]).toEqual([type, 12]);
  });

  it("takes a boolean as 1 or 0", () => {
    const decoder = { constant: { NO: 0, YES: 1 } };
    expect([1, 0].map((value) => valueOf("bool", ptr(value), { decoder }))).toEqual(["YES", "NO"]);
    expect(valueOf("bool", ptr(1), { decoder: { constant: { NO: 0 } } })).toBe(true);
  });

  it("compares 32-bit values by their bits, signed or unsigned, and prefers the exact number", () => {
    const nameOf = (type: string, names: Record<string, number>, value: NativePointer) => valueOf(type, value, { decoder: { constant: names } });
    expect(nameOf("int", { TOP_BIT: 0x80000000 }, negative(-2147483648))).toBe("TOP_BIT");
    expect(nameOf("int", { ALL: 0xffffffff, ERROR: -1 }, negative(-1))).toBe("ERROR");
    expect(nameOf("unsigned int", { ERROR: -1 }, negative(-1))).toBe("ERROR");
    expect(nameOf("unsigned int", { MAX: 0xffffffff }, negative(-1))).toBe("MAX");
    expect(nameOf("int", { TOP_BIT: 0x80000000 }, ptr(0x7fffffff))).toBe(0x7fffffff);
    // A long has 64 bits.
    expect(nameOf("long", { TOP_BIT: 0x80000000 }, negative(-2147483648))).toBe(-2147483648);
  });

  it("without constants is the number, with a warning", () => {
    const warnSpy = spyOn(logger, "warn");
    try {
      expect([valueOf("int", ptr(2), { decoder: "constant" }), valueOf("int", ptr(2), { decoder: "bitmask" })]).toEqual([2, 2]);
      expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
        "Decoder 'constant' doesn't fit int: Error: it needs its constants, e.g. 'decoder: { constant: { AF_INET: 2 } }'",
        "Decoder 'bitmask' doesn't fit int: Error: it needs its constants, e.g. 'decoder: { bitmask: { O_CREAT: 0x40 } }'",
      ]);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("decoder: bitmask", () => {
  const namesOf = (bitmask: Record<string, number>, value: NativePointer, type = "int") => valueOf(type, value, { decoder: { bitmask } });
  const FLAGS = { READ: 0x1, WRITE: 0x2, EXEC: 0x4, NONE: 0 };

  it("shows the names of the bits that are set in the order of the constants, and the other bits as hex", () => {
    expect(namesOf(FLAGS, ptr(0x5))).toEqual(["READ", "EXEC"]);
    expect(namesOf(FLAGS, ptr(0x103))).toEqual(["READ", "WRITE", "0x100"]);
    expect(namesOf(FLAGS, ptr(0))).toEqual(["NONE"]);
    expect(namesOf({ READ: 1 }, ptr(0))).toEqual([]);
    expect(namesOf({ LOW: 0x1, BOTH: 0x3 }, ptr(0x3))).toEqual(["BOTH"]);
  });

  it("only reads the bits of the type", () => {
    expect(namesOf(FLAGS, ptr("0xffffffff00000001"))).toEqual(["READ"]);
    expect(namesOf(FLAGS, ptr(0x101), "uint8_t")).toEqual(["READ"]);
  });
});

describe("the constants of system calls, e.g. { bitmask: openFlags }", () => {
  it("use the constants of the platform", () => {
    expect(valueOf("int", ptr(2), { decoder: { constant: "socketDomain" }, registry: TEST_REGISTRY })).toBe("AF_INET");
    expect(valueOf("int *", intsAt(1, 2), { decoder: { constant: "socketDomain" }, registry: TEST_REGISTRY }, { length: 2 })).toEqual([
      "AF_UNIX",
      "AF_INET",
    ]);
  });

  it("have the same names in the tables, which name them alone", () => {
    expect(valueOf("int", ptr(2), { decoder: "socketDomain", registry: TEST_REGISTRY })).toBe("AF_INET");
    expect(valueOf("int", ptr(1), { decoder: "socketType", registry: TEST_REGISTRY })).toEqual(
      valueOf("int", ptr(1), { decoder: { bitmask: "socketType" }, registry: TEST_REGISTRY }),
    );
  });

  it("are left out with a warning if there are none for the architecture, or none of this name", () => {
    const warnSpy = spyOn(logger, "warn");
    try {
      expect(valueOf("int", ptr(2), { decoder: { bitmask: "openFlags" } })).toBe(2);
      expect(valueOf("int", ptr(2), { decoder: { bitmask: "nope" }, registry: TEST_REGISTRY })).toBe(2);
      expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
        `Decoder 'bitmask' doesn't fit int: Error: 'openFlags' has values for Android and iOS on arm64 and x86_64, but this process is ${Process.platform} ${Process.arch}`,
        "Decoder 'bitmask' doesn't fit int: Error: frooky doesn't know the constants 'nope'",
      ]);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("decoder: utf16", () => {
  it("counts what the pointer points to: bytes, or units if frooky doesn't know it", () => {
    const hello = utf16At("--hello--");
    for (const type of ["const void *", "char *", "uint8_t *"]) {
      expect([type, valueOf(type, hello, { decoder: "utf16" }, { offset: 4, length: 10 })]).toEqual([type, "hello"]);
    }
    for (const type of ["uint16_t *", "char16_t *", "QChar *"]) {
      expect([type, valueOf(type, hello, { decoder: "utf16" }, { offset: 2, length: 5 })]).toEqual([type, "hello"]);
    }
    expect(valueOf("void *", hello, { decoder: "utf16" }, { length: 5 })).toBe("--");
    expect(valueOf("void *", utf16At("hello"), { decoder: "utf16" })).toBe("hello");
  });
});

describe("decoder: nullTerminatedArray", () => {
  const argv = pointersAt(text("ls"), text("-l"), NULL, text("not read"));
  const valuesOf = (type: string, value: NativePointer, settings = {}, slice?: DecoderArgValues) =>
    valueOf(type, value, { ...settings, decoder: "nullTerminatedArray" }, slice);

  it("shows the elements up to the NULL pointer", () => {
    expect(decode("char *const *", argv, { decoder: "nullTerminatedArray" })).toEqual({ type: "char *const *", value: ["ls", "-l"] });
    expect(valuesOf("char *[]", argv, {}, { offset: 1 })).toEqual(["-l"]);
    expect(valuesOf("char **", pointersAt(NULL))).toEqual([]);
    expect(valuesOf("char **", NULL)).toBeNull();
    expect(valuesOf("Text *", argv, { types: { Text: "char *" } })).toEqual(["ls", "-l"]);
    expect(valuesOf("FILE **", pointersAt(ptr(0x1000), NULL))).toEqual(["0x1000"]);
  });

  it("ends after maxItems elements", () => {
    expect(valuesOf("char **", argv, { maxItems: 1 })).toEqual(["ls", "[truncated at 1]"]);
    expect(valuesOf("char **", argv, { maxItems: 2 })).toEqual(["ls", "-l"]);
  });

  it("only fits a pointer to pointers", () => {
    const warnSpy = spyOn(logger, "warn");
    try {
      expect(valuesOf("char *", text("test"))).toBe("test");
      expect(warnSpy.mock.calls.map(([message]) => message)).toEqual(["Decoder 'nullTerminatedArray' doesn't fit char *"]);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("struct sockaddr *", () => {
  const [AF_UNIX, AF_INET, AF_INET6] = [1, 2, onAndroid ? 10 : 30];
  const registry = registryWith({ types: { "struct sockaddr": { decoder: "sockaddr" } } });
  const addressOf = (address: NativePointer, slice?: DecoderArgValues) => valueOf("const struct sockaddr *", address, { registry }, slice);

  function socketAddress(family: number, size: number): NativePointer {
    const address = alloc(size);
    writeSockaddrFamily(address, family, size);
    return address;
  }

  it("shows an address with its port, with and without a length", () => {
    const ipv4 = socketAddress(AF_INET, 16);
    ipv4.add(2).writeByteArray([0x01, 0xbb, 10, 0, 2, 16]);
    const ipv6 = socketAddress(AF_INET6, 28);
    ipv6.add(2).writeByteArray([0x01, 0xbb]);
    ipv6.add(23).writeU8(1);

    expect([addressOf(ipv4), addressOf(ipv4, { length: 16 })]).toEqual(["10.0.2.16:443", "10.0.2.16:443"]);
    expect([addressOf(ipv6), addressOf(ipv6, { length: 28 })]).toEqual(["[::1]:443", "[::1]:443"]);
    expect([addressOf(NULL), addressOf(ipv4, { length: null })]).toEqual([null, null]);
  });

  it("shows the path of a Unix socket", () => {
    const address = socketAddress(AF_UNIX, 110);
    address.add(2).writeUtf8String("/dev/socket/x");
    expect(addressOf(address)).toBe("/dev/socket/x");
  });
});

describe("decoder: as", () => {
  let warnSpy: Mock;
  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
  });
  afterEach(() => {
    warnSpy.mockRestore();
  });
  const warnings = () => warnSpy.mock.calls.map(([message]) => String(message));

  const types: InputTypes = { "struct point": { fields: [["int", "x"], ["int", "y"]] }, Meters: "int" }; // prettier-ignore

  it("shows what a pointer points to as another type", () => {
    const memory = intsAt(3, -4, 5);
    expect(decode("void *", memory, { types, decoder: { as: "struct point" } }).value).toEqual({ x: 3, y: -4 });
    expect(decode("const uint8_t *", memory.add(4), { types, decoder: { as: "Meters" } }).value).toBe(-4);
    expect(decode("void *", memory, { decoder: { as: "int[3]" } }).value).toEqual([3, -4, 5]);
    expect(decode("void *", NULL, { decoder: { as: "int" } }).value).toBeNull();
  });

  it("takes the part that a slice selects, which must have enough bytes", () => {
    const show = (slice: { offset?: number; length?: number }) =>
      decoderOf("void *", { types, slice, decoder: { as: "struct point" } }).decode(intsAt(1, 2, 3), slice).value;
    expect(show({ offset: 4 })).toEqual({ x: 2, y: 3 });
    expect(show({ length: 8 })).toEqual({ x: 1, y: 2 });
    expect(show({ length: 7 })).toBe("0x01000000020000");
    expect(warnings()[0]).toContain("it has 7 bytes, and a 'struct point' 8");
  });

  it("shows a copy of the bytes that an object holds", () => {
    const bytes = new Uint8Array([7, 0, 0, 0, 9, 0, 0, 0]);
    const objects: NativeRegistry["objects"] = {
      isType: (type) => type === "Data",
      ruleFor: () => ({ decoder: "bytes", bytes: (_, limit) => [bytes.slice(0, limit), bytes.length > limit] }),
    };
    const registry = { ...EMPTY_NATIVE_REGISTRY, objects };
    expect(decode("Data", ptr(1), { types, registry, decoder: { as: "struct point" } }).value).toEqual({ x: 7, y: 9 });
    expect(decode("Data", ptr(1), { registry, decoder: { as: "int[3]" } }).value).toBe("0x0700000009000000");
    expect(warnings()[0]).toContain("it has 8 bytes, and a 'int[3]' 12");
  });

  it("doesn't fit a number, an unknown type, an object, or a type that is shown as another one again", () => {
    expect(decode("int", ptr(5), { decoder: { as: "int" } }).value).toBe(5);
    const memory = intsAt(1);
    for (const as of ["Unknown", "struct loop"]) {
      const loop: InputTypes = { "struct loop": { fields: [["int", "x"]], decoder: { as: "struct loop" } } };
      expect(decode("void *", memory, { types: loop, decoder: { as } }).value).toBe(memory.toString());
    }
    expect(warnings()).toEqual([
      "Decoder 'as' doesn't fit int",
      "Decoder 'as' doesn't fit void *: Error: frooky can't read a 'Unknown' from memory",
      "Decoder 'as' doesn't fit void *: Error: 'types' shows a 'struct loop' as another type again",
    ]);
  });
});

describe("decoder: fd", () => {
  it("takes an integer of any size", () => {
    for (const type of ["int", "uintptr_t"]) {
      expect([type, valueOf(type, ptr(65000), { decoder: "fd", registry: TEST_REGISTRY })]).toEqual([type, { fd: 65000, path: null }]);
    }
  });
});

describe("decoder: elements", () => {
  it("shows an array by its elements", () => {
    expect(valueOf("int[2]", intsAt(1, 2), { decoder: "elements" })).toEqual([1, 2]);
  });
});
