import type { DecoderArgValues } from "../../../decoders/framework/decoderArgs";
import type { DecodeSettings } from "../../../decoders/framework/decoderTypes";
import { MAX_DEPTH_MARKER } from "../../../decoders/framework/expansionLimit";
import type { InputStructField, InputStructType } from "../../../input/inputStructTypes";
import type { InputTypes } from "../../../input/inputTypes";
import { readTypes } from "../../../input/inputTypes";
import { logger } from "../../../logger";
import { plainCharType } from "../helpers/nativeFridaType";
import { cModuleUnavailableReason } from "../../../gum/cModule";
import type { InputParamSettings } from "../../../input/inputSettings";
import { normalizeValueSettings } from "../../../input/inputSettings";
import type { DecoderChoice, Slice } from "../../../frookySettings";
import type { NativeRegistry } from "./nativeRegistry";
import { EMPTY_NATIVE_REGISTRY } from "./nativeRegistry";
import type { DecodedValue } from "../../../decoders/framework/decodedValue";
import type { ResolvedDecoder } from "../../../decoders/framework/decoderChain";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../defaultValues";
import { withTypes, usableTypes } from "../../hookFileTypes";
import { NativeDecoder } from "../nativeDecoder";
import { NativeDecoderResolver } from "./nativeDecoderResolver";

const canCompileCModule = cModuleUnavailableReason() === undefined;
const itWithCModule = canCompileCModule ? it : it.skip;

// Frida frees memory of its own once JavaScript no longer has its address, also if other memory has it.
const allocated: NativePointer[] = [];

function alloc(size: number): NativePointer {
  const memory = Memory.alloc(size);
  allocated.push(memory);
  return memory;
}

const bytesAt = (...bytes: number[]): NativePointer => alloc(bytes.length).writeByteArray(bytes);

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

describe("values of C", () => {
  let warnSpy: Mock;

  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  const warnings = () => warnSpy.mock.calls.map(([message]) => String(message));

  describe("numbers", () => {
    const numbers: [type: string, register: NativePointer, value: unknown][] = [
      ["bool", ptr("0x7f12345601"), true],
      ["_Bool", ptr("0x7f12345600"), false],
      ["char", ptr(65), 65],
      ["char", ptr(0xff), plainCharType() === "char" ? -1 : 255],
      ["signed char", ptr(0xff), -1],
      ["unsigned char", ptr(0x1ff), 255],
      ["int8_t", ptr(0x80), -128],
      ["uint8_t", ptr(0xff), 255],
      ["short", ptr(0x18000), -32768],
      ["uint16_t", ptr(0xffff), 65535],
      ["int", ptr("0x1234567800003039"), 12345],
      ["int", negative(-1), -1],
      ["unsigned int", negative(-1), 4294967295],
      ["long", ptr("0xffffffff80000000"), -2147483648],
      ["ssize_t", ptr(42), 42],
      ["size_t", negative(-1), "18446744073709551615"],
      ["int64_t", ptr("0x8000000000000001"), "-9223372036854775807"],
      ["uint64_t", ptr("0x20000000000001"), "9007199254740993"],
      ["float", ptr(0x3fc00000), 1.5],
      ["double", ptr("0x400921f9f01b866e"), 3.14159],
      ["float", ptr(0x7fc00000), "nan"],
      ["double", ptr("0x7ff0000000000000"), "inf"],
      ["double", ptr("0xfff0000000000000"), "-inf"],
    ];

    it("have the size and the sign of their type, in a register and in memory", () => {
      for (const [type, register, value] of numbers) {
        expect([type, decode(type, register, { name: "x" })]).toEqual([type, { type, name: "x", value }]);
        if (type !== "char" && type !== "unsigned char") expect([type, valueOf(`const ${type} *`, pointersAt(register))]).toEqual([type, value]);
      }
    });

    it("are shown as hex if frooky doesn't know their type", () => {
      expect(decode("SomeEnum", ptr(0x12345678))).toEqual({ type: "SomeEnum", value: "0x12345678" });
    });
  });

  describe("pointers", () => {
    it("are followed to what they point to", () => {
      expect(valueOf("int **", pointersAt(intsAt(42)))).toBe(42);
      expect(valueOf("int &", intsAt(42))).toBe(42);
      expect(valueOf("const char *const *", pointersAt(text("1.2.3")))).toBe("1.2.3");
      expect(valueOf("char ***", pointersAt(pointersAt(text("deep"))))).toBe("deep");
      expect(valueOf("void **", pointersAt(ptr(0x1000)))).toBe("0x1000");
    });

    it("are null if they are NULL, on any level", () => {
      for (const type of ["int *", "char **", "void *", "SSL *", "struct point *"]) expect([type, valueOf(type, NULL)]).toEqual([type, null]);
      expect(valueOf("char **", pointersAt(NULL))).toBeNull();
    });

    it("are addresses if frooky doesn't know what they point to", () => {
      for (const type of ["void *", "FILE*", "struct unknown *"]) {
        expect([type, valueOf(type, ptr(0x1234))]).toEqual([type, "0x1234"]);
      }
      expect(warnings()).toEqual([]);
    });

    it("are addresses with one warning if their memory can't be read", () => {
      const decoder = decoderOf("int *", { name: "count" });

      expect([decoder.decode(ptr(0x10)).value, decoder.decode(ptr(0x10)).value]).toEqual(["0x10", "0x10"]);
      expect(valueOf("char *", ptr(0x10))).toBe("0x10");
      expect(warnings()).toHaveLength(2);
      expect(warnings()[0]).toContain("Decoder 'elements' failed on int * 'count': Error: access violation");
    });
  });

  describe("arrays", () => {
    it("have the elements of a slice, or those of their type", () => {
      expect(valueOf("int *", intsAt(3, 1, 4, 1), {}, { length: 3 })).toEqual([3, 1, 4]);
      expect(valueOf("int *", intsAt(3, 1, 4, 1), {}, { length: 2, offset: 1 })).toEqual([1, 4]);
      expect(valueOf("int *", intsAt(3, 1, 4, 1), {}, { offset: 2 })).toBe(4);
      expect(valueOf("int[3]", intsAt(3, 1, 4, 1))).toEqual([3, 1, 4]);
      expect(valueOf("int[4]", intsAt(3, 1, 4, 1), {}, { offset: 3 })).toEqual([1]);
      expect(valueOf("int[2][2]", intsAt(3, 1, 4, 1))).toEqual([
        [3, 1],
        [4, 1],
      ]);
      expect(valueOf("float *", bytesAt(0, 0, 0xc0, 0x3f, 0, 0, 0x10, 0xc0), {}, { length: 2 })).toEqual([1.5, -2.25]);
      expect(valueOf("int64_t *", pointersAt(negative(-1), ptr("0x20000000000001")), {}, { length: 2 })).toEqual([-1, "9007199254740993"]);
    });

    it("can have pointers", () => {
      expect(valueOf("char **", pointersAt(text("alpha"), NULL, text("gamma")), {}, { length: 3 })).toEqual(["alpha", null, "gamma"]);
      expect(valueOf("char **", pointersAt(text("a"), text("b")), {}, { offset: 1 })).toBe("b");
      expect(valueOf("void **", pointersAt(ptr(0x1000), NULL), {}, { length: 2 })).toEqual(["0x1000", null]);
      expect(valueOf("char *[2]", pointersAt(text("a"), text("b")))).toEqual(["a", "b"]);
      expect(valueOf("char *[]", pointersAt(text("a"), text("b")))).toBe("a");
    });

    it("end after maxItems elements", () => {
      expect(valueOf("int *", intsAt(3, 1, 4), { maxItems: 2 }, { length: 3 })).toEqual([3, 1, "[truncated at 2]"]);
      expect(valueOf("int *", intsAt(3, 1, 4), { maxItems: 3 }, { length: 3 })).toEqual([3, 1, 4]);
    });
  });

  describe("a slice", () => {
    it("is the one of the call, also after a call with another one or without one", () => {
      const decoder = decoderOf("void *", { decoder: "hex", slice: { length: 2 } });
      const bytes = bytesAt(1, 2, 3, 4);
      const threeBytes = { length: 3 };
      const shown = [threeBytes, threeBytes, { length: 4 }, undefined, { length: 1, offset: 1 }].map((slice) => decoder.decode(bytes, slice).value);
      expect(shown).toEqual(["0x010203", "0x010203", "0x01020304", "0x0102", "0x02"]);
    });

    it("without a count is null, and only a warning if the count is no number", () => {
      const buffer = text("abc");
      for (const type of ["void *", "char *", "int *", "struct unknown *"]) {
        for (const length of [-1, "-1", null]) expect(valueOf(type, buffer, {}, { length })).toBeNull();
      }
      expect(warnings()).toEqual([]);

      const decoder = decoderOf("void *", { name: "buf", decoder: "hex", slice: { length: "many" } });
      expect([decoder.decode(buffer).value, decoder.decode(buffer).value]).toEqual([null, null]);
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toContain(
        "The 'slice' of void * 'buf' can't be used: Error: 'slice.length' must be a non-negative integer, but it is: \"many\"",
      );
    });

    it("ends where an array ends", () => {
      const bytes = bytesAt(0x68, 0x69, 0x21, 0x3f);
      const slices = [{ length: 9 }, { offset: 1, length: 9 }, { offset: 1 }, { offset: 2, length: 1 }, { offset: 9, length: 1 }, { offset: 9 }];

      expect(slices.map((slice) => valueOf("uint8_t[2]", bytes, {}, slice))).toEqual(["hi", "i", "i", "", "", ""]);
      expect(slices.map((slice) => valueOf("char[2]", bytes, {}, slice))).toEqual(["hi", "i", "i", "", "", ""]);
      expect(slices.map((slice) => valueOf("int[2]", intsAt(1, 2, 3, 4), {}, slice))).toEqual([[1, 2], [2], [2], [], [], []]);
      expect(warnings()).toEqual([]);
    });

    it("without a length has no effect on an address, with a warning", () => {
      const buffer = text("-text");

      expect(valueOf("void *", buffer, { name: "buf" }, { offset: 1 })).toBe(buffer.toString());
      expect(warnings()).toEqual(["The 'slice' of void * 'buf' has no effect without a 'length', as its type doesn't say how much it points to"]);
      expect(valueOf("void *", buffer, { decoder: "string" }, { offset: 1 })).toBe("text");
      expect(valueOf("char *", buffer, {}, { offset: 1 })).toBe("text");
      expect(warnings()).toHaveLength(1);
    });

    it("is only possible for memory", () => {
      for (const type of ["void *", "char *", "struct unknown *", "int[4]", "char **"])
        expect([type, decoderOf(type).isSliceable]).toEqual([type, true]);
      expect(decoderOf("int").isSliceable).toBe(false);
    });

    it("is checked by the decoder, and the next one is used if it can't take it", () => {
      const strings = Memory.alloc(3 * Process.pointerSize);
      ["a", "b"].forEach((string, i) => strings.add(i * Process.pointerSize).writePointer(text(string)));
      const slice = { length: 2 };

      expect(decoderOf("char **", { decoder: "nullTerminatedArray", slice }).decode(strings, slice).value).toEqual(["a", "b"]);
      expect(warnings()).toEqual(["Decoder 'nullTerminatedArray' doesn't fit char **: Error: it ends at NULL, so it has no 'slice.length'"]);
    });
  });

  describe("text", () => {
    it("ends at its terminator, or has the length of a slice", () => {
      expect(decode("char*", text("grüezi 🙂"))).toEqual({ type: "char*", value: "grüezi 🙂" });
      expect(valueOf("const unsigned char *", text("world"))).toBe("world");
      expect(valueOf("char *", text("--secret--"), {}, { offset: 2 })).toBe("secret--");
      expect(valueOf("char *", text("--secret--"), {}, { offset: 2, length: 6 })).toBe("secret");
      expect(valueOf("char *", bytesAt(0x61, 0x62, 0x00, 0x63, 0x64), {}, { length: 5 })).toBe("ab.cd");
      expect(valueOf("char *", bytesAt(0x41, 0xff, 0x42, 0x00))).toBe("A.B");
      expect(valueOf("char *", text(""))).toBe("");
      expect(valueOf("char *", text("a"), {}, { length: 0 })).toBe("");
    });

    it("is cut at maxLength bytes, but no character is", () => {
      expect(valueOf("char *", text("abcdef"), { maxLength: 3 })).toBe("abc...");
      expect(valueOf("char *", text("abc"), { maxLength: 3 })).toBe("abc");
      expect(valueOf("char *", text("Chuchichäschtli"), { maxLength: 9 })).toBe("Chuchich...");
      expect(valueOf("char *", text("Chuchichäschtli"), { maxLength: 10 })).toBe("Chuchichä...");
      expect(valueOf("char *", text("abcdef"), { maxLength: 2 }, { length: 5 })).toBe("ab...");
    });

    it("can be longer than a page of memory, and end with the last one that can be read", () => {
      const long = "x".repeat(Process.pageSize + 900);
      expect(valueOf("char *", text(long), { maxLength: 100_000 })).toBe(long);
      expect(valueOf("char *", text(long), { maxLength: Process.pageSize + 400 })).toBe("x".repeat(Process.pageSize + 400) + "...");

      const pages = alloc(2 * Process.pageSize);
      const lastPage = pages.add(Process.pageSize);
      lastPage.sub(6).writeByteArray([0x61, 0, 0x62, 0, 0x63, 0]);
      lastPage.sub(9).writeByteArray([0x78, 0x79, 0x7a]);
      Memory.protect(lastPage, Process.pageSize, "---");
      try {
        expect(valueOf("char *", lastPage.sub(9))).toBe("xyza");
        expect(valueOf("char16_t *", lastPage.sub(6))).toBe("abc");
      } finally {
        Memory.protect(lastPage, Process.pageSize, "rw-");
      }
    });

    it("is UTF-16 for the types of its code units", () => {
      expect(valueOf("const char16_t *", utf16At("Grüße 📱\0rest"))).toBe("Grüße 📱");
      expect(valueOf("char16_t *", utf16At("--hello--"), {}, { offset: 2, length: 5 })).toBe("hello");
      expect(valueOf("QChar *", utf16At("ab\0cd"), { types: { QChar: "char16_t" } }, { length: 5 })).toBe("ab\0cd");
      expect(valueOf("char16_t *", utf16At("abcdef"), { maxLength: 3 })).toBe("abc...");
      expect(valueOf("char16_t *", utf16At("abcdef"), { maxLength: 3 }, { length: 6 })).toBe("abc...");
      expect(valueOf("char16_t[8]", utf16At("ab\0cdefg"))).toBe("ab");
      expect(valueOf("char16_t *", utf16At("ab📱cd"), { maxLength: 3 })).toBe("ab...");
      expect(valueOf("char16_t *", utf16At("abc"), { types: { char16_t: "uint16_t" } })).toBe("abc");
      expect(valueOf("char16_t *", utf16At("ab"), { decoder: "hex" }, { length: 2 })).toBe("0x61006200");
    });

    it("of UTF-16 can start at an odd address and span two pages", () => {
      const start = alloc(2 * Process.pageSize).add(Process.pageSize - 5);
      "abcde\0".split("").forEach((char, i) => start.add(i * 2).writeU16(char.charCodeAt(0)));
      expect(valueOf("char16_t *", start)).toBe("abcde");
    });

    it("ends at its terminator for a negative length, which only these decoders tell the hook manager", () => {
      const isText = (type: string, decoder?: string) => decoderOf(type, { decoder }).isTerminatedText;
      expect([isText("char *"), isText("const char16_t *"), isText("void *", "string"), isText("void *", "utf16")]).toEqual([true, true, true, true]);
      expect([isText("unsigned char *"), isText("void *"), isText("char **"), isText("void *", "hex"), isText("int")]).toEqual(Array(5).fill(false));
    });
  });

  describe("buffers", () => {
    const printable = bytesAt(0x58, 0x59, 0x5a);
    const binary = bytesAt(0x00, 0x59, 0xff);

    it("are shown according to byteFormat", () => {
      for (const type of ["void *", "const unsigned char *", "uint8_t *", "int8_t *", "struct unknown *"]) {
        expect([type, valueOf(type, printable, {}, { length: 3 })]).toEqual([type, "XYZ"]);
        expect(valueOf(type, binary, {}, { length: 3 })).toBe("0x0059ff");
        expect(valueOf(type, printable, { byteFormat: "hex" }, { length: 3 })).toBe("0x58595a");
        expect(valueOf(type, binary, { byteFormat: "string" }, { length: 3 })).toBe(".Y.");
      }
      expect(valueOf("uint8_t[3]", binary)).toBe("0x0059ff");
      expect(valueOf("void *", printable, {}, { length: 0 })).toBe("");
      expect(valueOf("void *", printable, { byteFormat: "hex" }, { length: 0 })).toBe("0x");
    });

    it("are cut at maxLength bytes", () => {
      expect(valueOf("void *", binary, { maxLength: 2 }, { length: 1_000_000_000 })).toBe("0x0059...");
      expect(valueOf("void *", binary, { maxLength: 3 }, { length: 3 })).toBe("0x0059ff");
    });
  });

  describe("decoders of all languages", () => {
    it("string, hex, base64 and sha256 read the memory of a pointer", () => {
      expect(decode("void *", text("hello"), { decoder: "string" })).toEqual({ type: "void *", value: "hello" });
      expect(valueOf("uint8_t[16]", text("hello"), { decoder: "string" })).toBe("hello");
      expect(valueOf("const char *", bytesAt(0x48, 0x69, 0x00, 0x21), { decoder: "hex" })).toBe("0x4869");
      expect(valueOf("char *", bytesAt(0x48, 0x00, 0x69, 0xff), { decoder: "hex" }, { length: 4 })).toBe("0x480069ff");
      expect(valueOf("SSL *", bytesAt(1, 2, 3, 4), { decoder: "hex", maxLength: 2 }, { length: 4 })).toBe("0x0102...");
      expect(valueOf("int *", intsAt(1, 2), { decoder: "hex" })).toBe("0x01000000");
      expect(valueOf("int *", intsAt(1, 2), { decoder: "hex" }, { length: 2 })).toBe("0x0100000002000000");
      expect(valueOf("void *", text("abc"), { decoder: "sha256" }, { length: 3 })).toBe(
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      );
      expect(valueOf("void *", NULL, { decoder: "hex" }, { length: 4 })).toBeNull();
      expect(warnings()).toEqual([]);
    });

    it("sha256 reads at most `maxBytesRead`, and shows a larger value as without it", () => {
      const zeros = Memory.alloc(1024 * 1024 + 1);
      const decoder = "sha256" as const;
      const ofLength = (length: number) => Checksum.compute("sha256", new ArrayBuffer(length));
      expect(valueOf("void *", zeros, { decoder }, { length: 1024 * 1024 })).toBe(ofLength(1024 * 1024));
      expect(valueOf("void *", zeros, { decoder, maxBytesRead: 1024 * 1024 + 1 }, { length: 1024 * 1024 + 1 })).toBe(ofLength(1024 * 1024 + 1));
      expect(warnings()).toEqual([]);

      expect(valueOf("void *", zeros, { decoder, maxLength: 2 }, { length: 1024 * 1024 + 1 })).toBe("0x0000...");
      expect(valueOf("void *", zeros, { decoder, maxBytesRead: 3 }, { length: 4 })).toBe("0x00000000");
      expect(warnings()[0]).toBe("Decoder 'sha256' failed on void *: Error: it has more than 1048576 bytes, the limit of 'maxBytesRead'");
    });

    it("string and hex show a number, and base64 doesn't fit one", () => {
      expect([valueOf("int", ptr(255), { decoder: "string" }), valueOf("bool", ptr(1), { decoder: "string" })]).toEqual(["255", "true"]);
      expect([valueOf("int", ptr(255), { decoder: "hex" }), valueOf("bool", ptr(1), { decoder: "hex" })]).toEqual(["0xff", "0x1"]);
      expect(warnings()).toEqual([]);
      expect(valueOf("int", ptr(255), { decoder: "base64" })).toBe(255);
      expect(warnings()[0]).toContain("base64");
    });

    it("string, hex and base64 read what the pointers behind a pointer point to", () => {
      expect(valueOf("char **", pointersAt(text("hi")), { decoder: "hex" })).toBe("0x6869");
      expect(valueOf("void **", pointersAt(text("SGVsbG8=")), { decoder: "base64" })).toBe("Hello");
      expect(valueOf("void **", pointersAt(text("a"), NULL), { decoder: "string" }, { length: 2 })).toEqual(["a", null]);
    });

    it("count the elements of an array or a slice, whatever their size is", () => {
      const letters = text("ABCDEFGHIJKLMNOP");
      expect(valueOf("uint32_t[4]", letters, { decoder: "string" })).toBe("ABCDEFGHIJKLMNOP");
      for (const [decoder, value] of [
        ["string", "EFGHIJKL"],
        ["hex", "0x45464748494a4b4c"],
      ])
        expect(valueOf("uint32_t *", letters, { decoder }, { offset: 1, length: 2 })).toBe(value);
    });

    it("hex shows the bits of a number at the size of its type", () => {
      expect(valueOf("int", ptr(255), { decoder: "hex" })).toBe("0xff");
      expect(valueOf("int", negative(-1), { decoder: "hex" })).toBe("0xffffffff");
      expect(valueOf("uint8_t", ptr(0x1ff), { decoder: "hex" })).toBe("0xff");
      expect(valueOf("long", negative(-1), { decoder: "hex" })).toBe("0xffffffffffffffff");
      expect(valueOf("float", ptr("0x3fc00000"), { decoder: "hex" })).toBe("0x3fc00000");
      expect(valueOf("double", ptr("0xbff0000000000000"), { decoder: "hex" })).toBe("0xbff0000000000000");
    });

    it("base64 decodes text, and only reads as much as maxLength needs", () => {
      expect(valueOf("char *", text("SGVsbG8="), { decoder: "base64" })).toBe("Hello");
      expect(valueOf("void *", text("--SGVsbG8=--"), { decoder: "base64" }, { offset: 2, length: 8 })).toBe("Hello");
      expect(valueOf("void *", text("AAECAwQFBgcICQoLDA0ODw=="), { decoder: "base64" })).toBe("0x000102030405060708090a0b0c0d0e0f");
      expect(valueOf("void *", text("SGVsbG8gV29ybGQ="), { decoder: "base64", maxLength: 4 }, { length: 1_000_000_000 })).toBe("Hell...");
      expect(warnings()).toEqual([]);
      const invalid = text("not-valid-base64*");
      expect([valueOf("char *", invalid, { decoder: "base64" }), valueOf("void *", invalid, { decoder: "base64" })]).toEqual([
        "not-valid-base64*",
        invalid.toString(),
      ]);
      expect(warnings()).toHaveLength(2);
    });

    it("apply to the elements of an array if they don't fit the array", () => {
      expect(valueOf("int *", intsAt(1, 2), { decoder: { constant: { ONE: 1, TWO: 2 } } }, { length: 2 })).toEqual(["ONE", "TWO"]);
      expect(valueOf("int *", intsAt(2), { decoder: { constant: { TWO: 2 } } })).toBe("TWO");
      expect(valueOf("int[2]", intsAt(1, 3), { decoder: { bitmask: { A: 1, B: 2 } } })).toEqual([["A"], ["A", "B"]]);
    });

    it("are left out with a warning if they fit nothing", () => {
      expect(valueOf("int", ptr(7), { name: "n", decoder: "base64" })).toBe(7);
      expect(valueOf("SSL *", ptr(0x10), { name: "ssl", decoder: "objectId" })).toBe("0x10");
      expect(warnings()).toEqual(["Decoder 'base64' doesn't fit int 'n'", "Decoder 'objectId' doesn't fit SSL * 'ssl'"]);
    });
  });

  describe("structs", () => {
    const TYPES: InputTypes = {
      "struct point": {
        fields: [
          ["int", "x"],
          ["int", "y"],
        ],
      },
      "struct buffer": {
        fields: [
          ["uint8_t", "kind"],
          ["const uint8_t *", "data", { slice: { length: "len" } }],
          ["uint32_t", "len"],
          ["char[8]", "tag"],
          ["struct point", "origin"],
          ["struct point *", "points", { slice: { length: "count" } }],
          ["uint16_t", "count"],
          ["double", "scale"],
          ["flags_t", "flags", { decoder: { bitmask: { READ: 1, WRITE: 2 } } }],
          ["struct buffer *", "next"],
        ],
      },
      flags_t: "unsigned int",
    };
    const C_SOURCE = `
#include <stdint.h>
struct point { int x; int y; };
struct buffer {
  uint8_t kind; const uint8_t *data; uint32_t len; char tag[8]; struct point origin;
  struct point *points; uint16_t count; double scale; unsigned int flags; struct buffer *next;
};
static const uint8_t bytes[4] = { 0xde, 0xad, 0xbe, 0xef };
static struct point points[2] = { { 1, -2 }, { 3, 4 } };
static struct buffer last = { 2, 0, 0, "end", { 0, 0 }, 0, 0, 0.5, 2, 0 };
static struct buffer first = { 1, bytes, 4, "frooky", { 7, -8 }, points, 2, 1.5, 3, &last };
static struct buffer *out = &first;
struct buffer *get_buffer(void) { return &first; }
struct buffer **get_out(void) { return &out; }
struct point *get_points(void) { return points; }
`;
    const POINTS = [
      { x: 1, y: -2 },
      { x: 3, y: 4 },
    ];
    const LAST = {
      kind: 2,
      data: null,
      len: 0,
      tag: "end",
      origin: { x: 0, y: 0 },
      points: null,
      count: 0,
      scale: 0.5,
      flags: ["WRITE"],
      next: null,
    };
    const FIRST = {
      ...{ kind: 1, data: "0xdeadbeef", len: 4, tag: "frooky", origin: { x: 7, y: -8 }, points: POINTS, count: 2, scale: 1.5 },
      ...{ flags: ["READ", "WRITE"], next: LAST },
    };
    let module: CModule | undefined;
    const inC = (name: string): NativePointer => {
      module ??= new CModule(C_SOURCE);
      return new NativeFunction(module[name] as NativePointer, "pointer", [])();
    };

    itWithCModule("have the fields that a C compiler has written, each by its type and settings", () => {
      expect(decode("const struct buffer *", inC("get_buffer"), { types: TYPES })).toEqual({ type: "const struct buffer *", value: FIRST });
      expect(valueOf("struct buffer **", inC("get_out"), { types: TYPES })).toEqual(FIRST);
    });

    itWithCModule("can be the elements of an array", () => {
      const points = inC("get_points");
      expect(valueOf("struct point *", points, { types: TYPES }, { length: 2 })).toEqual(POINTS);
      expect(valueOf("struct point *", points, { types: TYPES }, { length: 1, offset: 1 })).toEqual([POINTS[1]]);
      expect(valueOf("struct point *", points, { types: TYPES, maxItems: 1 }, { length: 2 })).toEqual([POINTS[0], "[truncated at 1]"]);
      expect(valueOf("struct point *", points, { types: TYPES, maxItems: 2 }, { length: 2 })).toEqual(POINTS);
    });

    itWithCModule("end at maxDepth", () => {
      const buffer = inC("get_buffer");
      const nested = { origin: MAX_DEPTH_MARKER, points: MAX_DEPTH_MARKER, next: MAX_DEPTH_MARKER };
      expect(valueOf("struct buffer *", buffer, { types: TYPES, maxDepth: 1 })).toEqual({ ...FIRST, ...nested });
    });

    itWithCModule("take all decoders, e.g. for some of their fields or for their bytes", () => {
      const point = inC("get_points");
      const types = TYPES;
      expect(valueOf("struct point *", point, { types, decoder: { fields: ["y"] } })).toEqual({ y: -2 });
      expect(valueOf("struct point *", point, { types, decoder: { fields: [["x", "left", { decoder: "hex" }], "y"] } })).toEqual({
        left: "0x1",
        y: -2,
      });
      expect(valueOf("struct point *", point, { types, decoder: { fields: ["y"] } }, { length: 2 })).toEqual([{ y: -2 }, { y: 4 }]);
      expect(valueOf("struct point *", point, { types, decoder: "hex" })).toBe("0x01000000feffffff");
      expect(valueOf("struct point *", point, { types, decoder: { fields: ["z"] } })).toEqual(POINTS[0]);
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toContain("Decoder 'fields' doesn't fit struct point");
      expect(warnings()[0]).toContain("it has no field 'z', only x, y");
    });

    it("are addresses if they can't be read, with a warning", () => {
      expect(valueOf("struct point *", ptr(8), { types: TYPES, name: "from" })).toBe("0x8");
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toContain("Decoder 'fields' failed on struct point in struct point * 'from': Error: access violation");
    });

    it("cut a char array at its first NUL, at its end and at maxLength", () => {
      const types: InputTypes = {
        name_t: {
          fields: [
            ["char[4]", "short"],
            ["char[8]", "long"],
          ],
        },
      };
      const memory = bytesAt(0x61, 0x62, 0x63, 0x64, 0x65, 0x66, 0x00, 0x67, 0x68, 0x69, 0x6a, 0x6b);
      expect(valueOf("name_t *", memory, { types })).toEqual({ short: "abcd", long: "ef" });
      expect(valueOf("name_t *", memory, { types, maxLength: 2 })).toEqual({ short: "ab...", long: "ef" });
    });

    it("that contain each other are decoded as deep as maxDepth says, also in types or for a field", () => {
      const node = Memory.alloc(16);
      node.writePointer(node).add(8).writeS32(7);
      const typesWith = (ofType: object, ofField: object): InputTypes => ({
        "struct node": {
          fields: [
            ["struct node *", "next", ofField],
            ["int", "id"],
          ],
          ...ofType,
        },
      });
      const levelsOf = (types: InputTypes, settings: TestSettings = {}): number => {
        let levels = 0;
        for (let shown = valueOf("struct node *", node, { types, ...settings }); typeof shown === "object"; shown = shown.next) levels++;
        return levels;
      };

      expect(levelsOf(typesWith({}, {}), { maxDepth: 3 })).toBe(3);
      expect(levelsOf(typesWith({ maxDepth: 3 }, {}))).toBe(3);
      // The field is in the second level.
      expect(levelsOf(typesWith({}, { maxDepth: 3 }))).toBe(4);
      expect(levelsOf(typesWith({ maxDepth: 1000, maxItems: 1 }, {}))).toBe(50);
      expect(levelsOf(typesWith({}, {}), { maxDepth: 1000, maxItems: 1 })).toBe(50);
    });

    it("have the limits of the pointer to them before those in types", () => {
      const session = Memory.alloc(16).writePointer(text("abcdefgh"));
      session.add(8).writeByteArray([0x61, 0x62, 0x63, 0x64]);
      const fields: InputStructField[] = [
        ["const char *", "name"],
        ["uint8_t[4]", "id"],
      ];
      const types: InputTypes = { "struct session": { fields, maxLength: 2, byteFormat: "hex" } };

      expect(valueOf("struct session *", session, { types })).toEqual({ name: "ab...", id: "0x6162..." });
      expect(valueOf("struct session *", session, { types, maxLength: 3 })).toEqual({ name: "abc...", id: "0x616263..." });
      expect(valueOf("struct session *", session, { types, byteFormat: "string" })).toEqual({ name: "ab...", id: "ab..." });
      expect(valueOf("struct session **", pointersAt(session), { types, maxLength: 3 })).toEqual({ name: "abc...", id: "0x616263..." });
    });

    it("read the offset and the count of a slice from other fields, also behind a pointer", () => {
      const types: InputTypes = {
        list: {
          fields: [
            ["int *", "items", { slice: { length: "count" } }],
            ["size_t *", "count"],
          ],
        },
      };
      expect(valueOf("list *", pointersAt(intsAt(1, 2, 3), pointersAt(ptr(2))), { types })).toEqual({ items: [1, 2], count: 2 });
      expect(valueOf("list *", pointersAt(intsAt(1, 2, 3), NULL), { types })).toEqual({ items: null, count: null });
      const withOffset: InputTypes = {
        list: {
          fields: [
            ["int *", "items", { slice: { offset: "first", length: "count" } }],
            ["int", "first"],
            ["int", "count"],
          ],
        },
      };
      const list = pointersAt(intsAt(1, 2, 3, 4), ptr("0x200000001"));
      expect(valueOf("list *", list, { types: withOffset })).toEqual({ items: [2, 3], first: 1, count: 2 });
      expect(warnings()).toEqual([]);
    });

    it("of the hook file win over those of the platform", () => {
      const registry = registryWith({
        types: { "struct point": { fields: [["long", "only"]] }, "struct sockaddr": { decoder: "sockaddr" } },
      });
      const memory = intsAt(5, 6, 0, 0);
      expect(valueOf("struct point *", memory, { registry, types: TYPES })).toEqual({ x: 5, y: 6 });
      expect(valueOf("struct point *", memory, { registry })).toEqual({ only: 25769803781 });
      expect(decoderOf("const struct sockaddr *", { registry }).decoderName).toBe("sockaddr");
      const own: InputTypes = { "struct sockaddr": { fields: [["int", "first"]] } };
      expect(valueOf("struct sockaddr *", memory, { registry, types: own })).toEqual({ first: 5 });
    });

    it("of the hook file also win where frooky has a decoder and a length in bytes for one value of the type", () => {
      const info: InputStructType = {
        fields: [
          ["struct sockaddr *", "address", { slice: { length: "size" } }],
          ["int", "size"],
        ],
      };
      const registry = registryWith({ types: { "struct info": info, "struct sockaddr": { decoder: "sockaddr" } } });
      const types: InputTypes = { "struct sockaddr": { fields: [["int", "first"]] }, Address: "struct sockaddr *" };
      const memory = pointersAt(intsAt(5, 6, 7, 8), ptr(16));
      expect(valueOf("struct info *", memory, { registry, types })).toEqual({ address: { first: 5 }, size: 16 });

      const settings = normalizeValueSettings({ decoder: "sockaddr", slice: { length: "size" } }, DEFAULT_BASE_DECODER_SETTINGS);
      for (const type of ["const struct sockaddr *", "Address"]) {
        const { returns } = withTypes({ returns: { type, settings, origin: "registry" as const } }, registry, readTypes(types));
        const decoder = new NativeDecoderResolver(returns, registry).resolveDecoder();
        expect(decoder.decode(intsAt(5, 6, 7, 8), { length: 16 }).value).toEqual({ first: 5 });
      }
    });
  });

  describe("types of the hook file", () => {
    it("show the name of a value and decode it as what it stands for", () => {
      const types: InputTypes = { GLfloat: "float", Id: "Handle", Handle: "int", Text: "char *", vec2: "GLfloat[2]" };
      expect(decode("GLfloat", ptr(0x3fc00000), { types, name: "x" })).toEqual({ type: "GLfloat", name: "x", value: 1.5 });
      expect(decode("Id", ptr("0x1234567800003039"), { types })).toEqual({ type: "Id", value: 12345 });
      expect(valueOf("Text", text("frooky"), { types })).toBe("frooky");
      expect(valueOf("Text *", pointersAt(text("a"), text("b")), { types }, { length: 2 })).toEqual(["a", "b"]);
      expect(valueOf("vec2 *", bytesAt(0, 0, 0xc0, 0x3f, 0, 0, 0x10, 0xc0), { types })).toEqual([1.5, -2.25]);
    });

    it("give all values of a type a decoder and limits, also in pointers, arrays and structs", () => {
      const types: InputTypes = {
        GLenum: ["unsigned int", { decoder: { constant: { GL_LINES: 1, GL_QUADS: 7 } } }],
        uuid_t: ["unsigned char *", { decoder: "hex", slice: { length: 4 } }],
        Name: ["char *", { maxLength: 3 }],
        "struct draw": {
          fields: [
            ["GLenum", "mode"],
            ["uuid_t", "id"],
            ["Name", "label"],
          ],
        },
      };
      expect(valueOf("GLenum", ptr(7), { types })).toBe("GL_QUADS");
      expect(valueOf("GLenum *", intsAt(1, 7), { types }, { length: 2 })).toEqual(["GL_LINES", "GL_QUADS"]);
      expect(valueOf("uuid_t", bytesAt(1, 2, 3, 4, 5), { types })).toBe("0x01020304");
      expect(valueOf("uuid_t", bytesAt(1, 2, 3, 4, 5), { types }, { length: 2 })).toBe("0x0102");
      expect(valueOf("Name", text("abcdef"), { types })).toBe("abc...");
      expect(valueOf("Name", text("abcdef"), { types, maxLength: 5 })).toBe("abcde...");
      const draw = pointersAt(ptr(1), bytesAt(1, 2, 3, 4), text("abcdef"));
      expect(valueOf("struct draw *", draw, { types })).toEqual({ mode: "GL_LINES", id: "0x01020304", label: "abc..." });
    });

    it("win over what frooky knows about a field, but not over what the hook file says about it", () => {
      const point: InputStructType = { fields: [["int", "x", { decoder: { constant: { ONE: 1 } } }]] };
      const registry = registryWith({ types: { "struct point": point } });
      const types: InputTypes = { int: { decoder: "hex" } };
      expect(valueOf("struct point *", intsAt(1), { registry })).toEqual({ x: "ONE" });
      expect(valueOf("struct point *", intsAt(1), { registry, types })).toEqual({ x: "0x1" });
      expect(valueOf("struct point *", intsAt(1), { types: { ...types, "struct point": point } })).toEqual({ x: "ONE" });
    });

    it("reach a struct without known fields through the pointer to it", () => {
      const registry = registryWith({ types: { "struct sockaddr": { decoder: "sockaddr" } } });
      const types: InputTypes = { "struct sockaddr": { decoder: "hex" }, "struct secret": { decoder: "hex" } };
      const memory = bytesAt(1, 2, 3, 4);
      expect(valueOf("const struct sockaddr *", memory, { registry, types }, { length: 4 })).toBe("0x01020304");
      expect(valueOf("struct secret *", memory, { types }, { length: 2 })).toBe("0x0102");
    });

    it("can show only some fields of a struct everywhere", () => {
      const types: InputTypes = {
        "struct point": {
          fields: [
            ["int", "x"],
            ["int", "y"],
          ],
          decoder: { fields: [["y", "top"]] },
        },
      };
      expect(valueOf("struct point *", intsAt(1, 2, 3, 4), { types }, { length: 2 })).toEqual([{ top: 2 }, { top: 4 }]);
      expect(valueOf("struct point *", intsAt(1, 2), { types, decoder: "fields" })).toEqual({ x: 1, y: 2 });
    });

    it("that stand for each other are unknown, but one can stand for itself to have settings", () => {
      const types: InputTypes = { A: "B *", B: "A" };
      expect(valueOf("A", ptr(0x1000), { types })).toBe("0x1000");
      expect(valueOf("A *", ptr(0x1000), { types })).toBe("0x1000");
      expect(valueOf("int", ptr(10), { types: { int: ["int", { decoder: "hex" }] } })).toBe("0xa");
    });
  });
});

describe("a decoder for a type of C", () => {
  class SessionDecoder extends NativeDecoder {
    static override readonly types = ["struct session"];

    decode(session: NativePointer, settings: DecodeSettings) {
      const [token] = this.toText(session.add(8).readPointer(), settings);
      const keyLength = session.add(24).readU64().toNumber();
      return {
        user: this.decodeAs("char *", session.readPointer()),
        algorithm: JSON.parse(token.split(".")[0]).alg,
        key: this.decodeAs("void *", session.add(16).readPointer(), { length: keyLength }),
        expires: new Date(session.add(32).readS64().toNumber() * 1000).toISOString(),
        onClose: session.add(40).readPointer(),
        position: this.decodeAs("struct point *", session.add(48).readPointer()),
      };
    }
  }
  class ModeDecoder extends NativeDecoder {
    static override readonly types = ["app_mode"];

    decode(mode: NativePointer): string {
      return `0${Number(this.toNumber(mode)).toString(8)}`;
    }
  }
  const registry = registryWith({ decoders: { SessionDecoder, ModeDecoder }, types: { app_mode: "unsigned int", session_t: "struct session" } });
  const types: InputTypes = { "struct point": "struct point { int x; int y; };" };

  function sessionAt(user: NativePointer): NativePointer {
    const session = alloc(56);
    [user, text('{"alg":"HS256"}.x'), bytesAt(0, 255), ptr(2), ptr(1_798_354_800), ptr(0x1234), intsAt(1, 2)].forEach((value, i) =>
      session.add(i * 8).writePointer(value),
    );
    return session;
  }
  const DECODED = {
    user: "alice",
    algorithm: "HS256",
    key: "0x00ff",
    expires: "2026-12-27T07:00:00.000Z",
    onClose: "0x1234",
    position: { x: 1, y: 2 },
  };

  it("gets the pointer to a struct, also by another name of it", () => {
    expect(decode("const struct session *", sessionAt(text("alice")), { registry, types }).value).toEqual(DECODED);
    expect(decode("session_t *", sessionAt(text("alice")), { registry, types }).value).toEqual(DECODED);
    expect(decode("struct session **", pointersAt(sessionAt(text("alice"))), { registry, types }).value).toEqual(DECODED);
  });

  it("shows NULL as null, cuts what it shows, and passes the settings on", () => {
    expect(decode("struct session *", NULL, { registry, types }).value).toBeNull();
    expect(decode("struct session *", sessionAt(NULL), { registry, types }).value).toEqual({ ...DECODED, user: null });
    expect(decode("struct session *", sessionAt(text("a".repeat(30))), { registry, types, maxLength: 20 }).value.user).toBe(`${"a".repeat(20)}...`);
  });

  it("reads the fields of a struct that frooky or the hook file knows", () => {
    class PointDecoder extends NativeDecoder {
      static override readonly decoderName = "sum";
      decode(point: NativePointer) {
        const { x, y } = this.toFields(point, "x", "y");
        return x + y;
      }
    }
    expect(decode("struct point *", intsAt(3, 4), { types, decoder: PointDecoder }).value).toBe(7);
  });

  it("can be for a number", () => {
    expect(decode("app_mode", ptr(0o644), { registry }).value).toBe("0644");
  });

  it("isn't used for a struct that the hook file describes", () => {
    const own: InputTypes = { "struct session": "struct session { uint32_t id; };" };
    expect(decode("struct session *", intsAt(7), { registry, types: own }).value).toEqual({ id: 7 });
  });
});
