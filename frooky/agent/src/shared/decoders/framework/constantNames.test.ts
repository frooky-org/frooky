import type { ConstantSet } from "./constantNames";
import { decodeBitmask, decodeConstant } from "./constantNames";

describe("constantNames", () => {
  describe("decodeConstant()", () => {
    const constants = { NONE: 0, ONE: 1, UNO: 1, BIG: 2 ** 40, MINUS: -1 };

    it("finds the first constant declared with the value, by number and by decimal string", () => {
      expect(decodeConstant(1, constants)).toBe("ONE");
      expect(decodeConstant("1", constants)).toBe("ONE");
      expect(decodeConstant(0, constants)).toBe("NONE");
      expect(decodeConstant(-1, constants)).toBe("MINUS");
      expect(decodeConstant(String(2 ** 40), constants)).toBe("BIG");
    });

    it("returns the value itself without a constant", () => {
      expect(decodeConstant(7, constants)).toBe(7);
      expect(decodeConstant("01", constants)).toBe("01");
    });

    it("compares all 64 bits, also of a constant beyond 2^53, which is text", () => {
      const large = { NOT_FOUND: "9223372036854775807", NEXT: "9007199254740993", ALL: "18446744073709551615" };

      expect(decodeConstant("9223372036854775807", large)).toBe("NOT_FOUND");
      expect(decodeConstant("9223372036854775806", large)).toBe("9223372036854775806");
      expect(decodeConstant("9007199254740993", large)).toBe("NEXT");
      expect(decodeConstant(-1, large, () => uint64("0xffffffffffffffff"))).toBe("ALL");
    });

    it("finds the constant that has the same 64 bits, signed or unsigned", () => {
      expect(decodeConstant("18446744073709551615", constants, () => uint64("0xffffffffffffffff"))).toBe("MINUS");
      expect(decodeConstant("-9223372036854775808", { TOP: "9223372036854775808" }, () => uint64("0x8000000000000000"))).toBe("TOP");
      // 128 bits
      expect(decodeConstant("1267650600228229401496703205376", constants)).toBe("1267650600228229401496703205376");
    });

    it("finds a constant that is a boolean, and the number of one for a boolean", () => {
      expect([true, false].map((value) => decodeConstant(value, { DEBUG: true, QUIET: false }))).toEqual(["DEBUG", "QUIET"]);
      expect([true, false].map((value) => decodeConstant(value, constants))).toEqual(["ONE", "NONE"]);
    });
  });

  describe("decodeBitmask()", () => {
    it("lists the set constants in declaration order and the remaining bits as hex", () => {
      const set: ConstantSet = { constants: { C: 4, A: 1, B: 2 } };
      expect(decodeBitmask(uint64(0x7), set)).toEqual(["C", "A", "B"]);
      expect(decodeBitmask(uint64(0x15), set)).toEqual(["C", "A", "0x10"]);
    });

    it("matches the constants with more bits first, and of those with as many the one declared first", () => {
      expect(decodeBitmask(uint64(0x101000), { constants: { O_DSYNC: 0x1000, O_SYNC: 0x101000 } })).toEqual(["O_SYNC"]);
      expect(decodeBitmask(uint64(0x7), { constants: { A: 0x3, B: 0x6 } })).toEqual(["A", "0x4"]);
      expect(decodeBitmask(uint64(0x7), { constants: { B: 0x6, A: 0x3 } })).toEqual(["B", "0x1"]);
    });

    it("decodes bits above 32, also of constants above 2^53 that are powers of two", () => {
      const set: ConstantSet = { constants: { LOW: 1, HIGH: 2 ** 40, TOP: 2 ** 63 } };
      expect(decodeBitmask(uint64("0x8000010000000001"), set)).toEqual(["LOW", "HIGH", "TOP"]);
      expect(decodeBitmask(uint64("0x200000000"), set)).toEqual(["0x200000000"]);
      expect(decodeBitmask(uint64("0x200000010"), set)).toEqual(["0x200000010"]);
    });

    it("shows a constant of 0 only if no bit is set", () => {
      const set: ConstantSet = { constants: { NONE: 0, A: 1 } };
      expect(decodeBitmask(uint64(0), set)).toEqual(["NONE"]);
      expect(decodeBitmask(uint64(1), set)).toEqual(["A"]);
      expect(decodeBitmask(uint64(0), { constants: { A: 1 } })).toEqual([]);
    });

    it("compares all 64 bits of a constant beyond 2^53, which is text", () => {
      const set: ConstantSet = { constants: { A: 1, MOST: "9223372036854775807", ALL: "18446744073709551615" } };
      expect(decodeBitmask(uint64("0xffffffffffffffff"), set)).toEqual(["ALL"]);
      expect(decodeBitmask(uint64("0x7fffffffffffffff"), set)).toEqual(["MOST"]);
      expect(decodeBitmask(uint64("0x7ffffffffffffffd"), set)).toEqual(["A", "0x7ffffffffffffffc"]);
      expect(decodeBitmask(uint64(4), set)).toEqual(["0x4"]);
      expect(decodeBitmask(uint64("0x8000000000000001"), { constants: { A: 1, TOP: "-9223372036854775808" } })).toEqual(["A", "TOP"]);
    });

    it("gives a constant below 0 as many bits as the value, 32 or 64", () => {
      const set: ConstantSet = { constants: { NONE: 0, A: 1, B: 2, ALL: -1 } };
      expect(decodeBitmask(uint64("0xffffffffffffffff"), set)).toEqual(["ALL"]);
      expect(decodeBitmask(uint64("0xffffffff"), set)).toEqual(["ALL"]);
      expect(decodeBitmask(uint64("0x1ffffffff"), set)).toEqual(["A", "B", "0x1fffffffc"]);
      expect(decodeBitmask(uint64(3), set)).toEqual(["A", "B"]);
      expect(decodeBitmask(uint64(0), set)).toEqual(["NONE"]);

      const top: ConstantSet = { constants: { TOP: -0x80000000, TWO: 0xc0000000 } };
      expect(decodeBitmask(uint64(0x80000000), top)).toEqual(["TOP"]);
      expect(decodeBitmask(uint64(0xc0000000), top)).toEqual(["TWO"]);
      expect(decodeBitmask(uint64("0xffffffff80000000"), top)).toEqual(["TOP"]);
    });

    it("never shows a constant that isn't 0 and has none of the 64 bits", () => {
      expect(decodeBitmask(uint64(5), { constants: { HUGE: 2 ** 64, A: 1 } })).toEqual(["A", "0x4"]);
    });

    it("names the enum field first and uses up its bits", () => {
      const set: ConstantSet = { constants: { O_CREAT: 0x40, O_X: 0x2 }, enumMask: 0x3, enumConstants: { O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2 } };
      expect(decodeBitmask(uint64(0x42), set)).toEqual(["O_RDWR", "O_CREAT"]);
      expect(decodeBitmask(uint64(0x40), set)).toEqual(["O_RDONLY", "O_CREAT"]);
      expect(decodeBitmask(uint64(0x43), set)).toEqual(["O_CREAT", "O_X", "0x1"]);
    });
  });
});
