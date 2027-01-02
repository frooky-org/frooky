import type { DecoderArgValues } from "../../decoders/framework/decoderArgs";
import { logger } from "../../logger";
import { CURRENT_PLATFORM } from "../../platform";
import type { InputParamSettings } from "../../input/inputSettings";
import { normalizeValueSettings } from "../../input/inputSettings";
import type { DecoderChoice, Slice } from "../../frookySettings";
import type { InputTypes } from "../../input/inputTypes";
import { readTypes } from "../../input/inputTypes";
import type { NativeRegistry } from "./framework/nativeRegistry";
import { EMPTY_NATIVE_REGISTRY } from "./framework/nativeRegistry";
import type { DecodedValue } from "../../decoders/framework/decodedValue";
import type { ResolvedDecoder } from "../../decoders/framework/decoderChain";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../defaultValues";
import { withTypes, usableTypes } from "../hookFileTypes";
import { NativeDecoderResolver } from "./framework/nativeDecoderResolver";
import type { SystemConstants } from "../../decoders/framework/constantNames";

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

function decoderOf(type: string, { name, types, registry = EMPTY_NATIVE_REGISTRY, ...settings }: TestSettings = {}): ResolvedDecoder<NativePointer> {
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

  it("compares all bits of a 64-bit value", () => {
    const decoder = { constant: { ...constant, NONE: 0 } };
    for (const type of ["long", "uint64_t"])
      expect([2 ** 32, 2 ** 32 + 2, 0xffffffff].map((value) => valueOf(type, ptr(String(value)), { decoder }))).toEqual([
        2 ** 32,
        2 ** 32 + 2,
        0xffffffff,
      ]);
    expect(valueOf("uint8_t", ptr(0xff), { decoder })).toBe("ERROR");
  });

  it("doesn't choose one of several constants with the same value in a map, with a warning, but does for a table of frooky", () => {
    const decoder = { constant: { ENCRYPT: 1, PUBLIC: 1, WRAP: 3 } };
    const warnSpy = spyOn(logger, "warn");
    try {
      expect([1, 3].map((value) => valueOf("int", ptr(value), { name: "mode", decoder }))).toEqual([1, "WRAP"]);
      expect(valueOf("int", ptr(1), { decoder: { bitmask: { READ: 1, OPEN: 1 } } })).toEqual(["0x1"]);
      expect(warnSpy.mock.calls.map(([message]) => message)[0]).toBe(
        "Decoder 'constant' can't name some values of int 'mode': ENCRYPT and PUBLIC have the same value. Leave out the one that isn't meant",
      );
    } finally {
      warnSpy.mockRestore();
    }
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

  it("gives a constant below 0 as many bits as the type", () => {
    for (const [type, top] of [
      ["int8_t", -128],
      ["short", -32768],
      ["int", -2147483648],
      ["int64_t", -2147483648],
    ] as const) {
      const names = { LOW: 1, TOP: top, ALL: -1 };
      expect([type, namesOf(names, negative(top), type), namesOf(names, negative(-1), type)]).toEqual([type, ["TOP"], ["ALL"]]);
    }
  });
});

describe("a decoder for integers", () => {
  const MAP = { ONE: 1, TWO: 2 };
  const CHOICES: DecoderChoice[] = [{ constant: MAP }, { bitmask: MAP }, "fd"];
  let warnSpy: Mock;
  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
  });
  afterEach(() => {
    warnSpy.mockRestore();
  });

  it("doesn't fit a double or a float", () => {
    expect(CHOICES.map((decoder) => valueOf("double", ptr("0x3ff8000000000000"), { decoder }))).toEqual([1.5, 1.5, 1.5]);
    expect(CHOICES.map((decoder) => valueOf("float", ptr("0x40000000"), { decoder }))).toEqual([2, 2, 2]);
    expect(warnSpy).toHaveBeenCalledTimes(6);
  });

  it("doesn't take the first character of a text", () => {
    for (const type of ["const char *", "unsigned char *"])
      expect([...CHOICES, "elements"].map((decoder) => valueOf(type, text("SGk="), { decoder }))).toEqual(["SGk=", "SGk=", "SGk=", "SGk="]);
    expect(valueOf("const char16_t *", utf16At("hi"), { decoder: { constant: MAP } })).toBe("hi");
    expect(warnSpy).toHaveBeenCalledTimes(9);
  });

  it("takes the number that a pointer points to", () => {
    expect(valueOf("int *", intsAt(1), { decoder: { constant: MAP } })).toBe("ONE");
    expect(valueOf("uint8_t *", intsAt(3), { decoder: { bitmask: MAP } })).toEqual(["ONE", "TWO"]);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe("a pointer without a length", () => {
  const SHA256_OF_1122 = "044e2f819a4a5992c46cbcb5d18f96236da924e27274ecb6a46f93903e272ca6";
  const NEEDS_LENGTH = "Error: it needs a 'slice' with a 'length', as a pointer doesn't say how much it points to";
  let warnSpy: Mock;
  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
  });
  afterEach(() => {
    warnSpy.mockRestore();
  });
  const warnings = () => warnSpy.mock.calls.map(([message]) => String(message));
  const bytesAt = (...bytes: number[]) => alloc(bytes.length + 1).writeByteArray(bytes);

  it("is no use for hex and sha256 if it can be a buffer", () => {
    const buffer = bytesAt(0x11, 0x22, 0, 0x44);
    for (const decoder of ["hex", "sha256"]) {
      expect(valueOf("const void *", buffer, { decoder })).toBe(buffer.toString());
      expect(valueOf("const uint8_t *", buffer, { decoder })).toBe(0x11);
      expect(valueOf("unsigned char *", bytesAt(0x41, 0x42, 0), { decoder })).toBe("AB");
      expect(valueOf("struct opaque *", buffer, { decoder })).toBe(buffer.toString());
      expect(valueOf("void **", pointersAt(buffer), { decoder })).toBe(buffer.toString());
    }
    expect(warnings()).toHaveLength(10);
    expect(warnings()[0]).toBe(`Decoder 'hex' doesn't fit const void *: ${NEEDS_LENGTH}`);

    warnSpy.mockClear();
    expect(valueOf("const void *", buffer, { decoder: "hex" }, { length: 4 })).toBe("0x11220044");
    expect(valueOf("const void *", buffer, { decoder: "sha256" }, { length: 2 })).toEqual({ sha256: SHA256_OF_1122 });
    expect(warnings()).toEqual([]);
  });

  it("is decoded up to the end of a text, also one of UTF-16", () => {
    expect(valueOf("const char *", bytesAt(0x11, 0x22, 0), { decoder: "sha256" })).toEqual({ sha256: SHA256_OF_1122 });
    expect(valueOf("const char *", text("Hi"), { decoder: "hex" })).toBe("0x4869");
    expect(valueOf("const char16_t *", utf16At("hi"), { decoder: "hex" })).toBe("0x68006900");
    expect(valueOf("const char16_t *", utf16At("hello"), { decoder: "hex", maxLength: 5 })).toBe("0x68006500...");
    const sha256 = valueOf("const char16_t *", utf16At("hello"), { decoder: "sha256" });
    expect(sha256).toEqual(valueOf("const void *", utf16At("hello"), { decoder: "sha256" }, { length: 10 }));
    expect(warnings()).toEqual([]);
  });

  it("has one number for hex, which isn't enough for sha256, and is no text", () => {
    expect(valueOf("int *", intsAt(1), { decoder: "hex" })).toBe("0x01000000");
    expect([1, 0].map((value) => valueOf("bool *", bytesAt(value, 7), { decoder: "hex" }))).toEqual(["0x01", "0x00"]);
    expect(warnings()).toEqual([]);

    expect(["sha256", "string"].map((decoder) => valueOf("int *", intsAt(0x41414141), { decoder }))).toEqual(Array(2).fill(0x41414141));
    expect(warnings()).toEqual(["sha256", "string"].map((decoder) => `Decoder '${decoder}' doesn't fit int *: ${NEEDS_LENGTH}`));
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

  it("are known to a filter by their numbers, also those of a field with several bits", () => {
    const presets = { openFlags: { constants: { O_CREAT: 0x40 }, enumMask: 0x3, enumConstants: { O_RDONLY: 0, O_WRONLY: 1 } } };
    const registry = registryWith({ constants: { ...TEST_REGISTRY.constants!, presets: { ...TEST_REGISTRY.constants!.presets, ...presets } } });
    expect(decoderOf("int", { decoder: { bitmask: "openFlags" }, registry }).filterConstants).toEqual({ O_RDONLY: 0, O_WRONLY: 1, O_CREAT: 0x40 });
    expect(decoderOf("int *", { decoder: { constant: "socketDomain" }, registry }).filterConstants).toEqual({ AF_UNIX: 1, AF_INET: 2 });
    expect(decoderOf("int", { decoder: { bitmask: "nope" }, registry }).filterConstants).toBeUndefined();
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

  it("ends at the NULL pointer also if the offset is behind it, and where an array ends", () => {
    for (const offset of [2, 3, 4]) expect([offset, valuesOf("char **", argv, {}, { offset })]).toEqual([offset, []]);
    expect(valuesOf("char *[1]", argv)).toEqual(["ls"]);
    expect(valuesOf("char *[1]", argv, { maxItems: 1 })).toEqual(["ls"]);
    expect(valuesOf("char **", argv, { maxItems: 1 }, { offset: 1 })).toEqual(["-l"]);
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
    address.add(2).writeUtf8String("/dev/socket/frooky_daemon");
    expect(addressOf(address)).toBe("/dev/socket/frooky_daemon");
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

  it("shows the numbers of an array as the hook file says", () => {
    const types: InputTypes = { int: { decoder: "hex" }, level: ["unsigned int", { decoder: { constant: { HIGH: 255 } } }] };

    expect(valueOf("int[2]", intsAt(1, 255), { types })).toEqual(["0x1", "0xff"]);
    expect(valueOf("level *", intsAt(1, 255), { types }, { length: 2 })).toEqual([1, "HIGH"]);
    expect(valueOf("unsigned int[3]", intsAt(1, 2, 3), { types, maxItems: 2 })).toEqual([1, 2, "[truncated at 2]"]);
  });
});
