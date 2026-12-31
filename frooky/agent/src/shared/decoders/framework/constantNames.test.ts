import type { ConstantSet } from "./constantNames";
import { decodeBitmask, decodeConstant, unambiguousConstants } from "./constantNames";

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
      expect(decodeConstant(-1, large, 64)).toBe("ALL");
    });

    it("finds the constant that has the same 64 bits, signed or unsigned", () => {
      expect(decodeConstant("18446744073709551615", constants, 64)).toBe("MINUS");
      expect(decodeConstant("-9223372036854775808", { TOP: "9223372036854775808" }, 64)).toBe("TOP");
      // 128 bits
      expect(decodeConstant("1267650600228229401496703205376", constants)).toBe("1267650600228229401496703205376");
    });

    it("compares a value signed and unsigned only in the size of its type", () => {
      const named = (value: number, size: number) => decodeConstant(value, { NONE: 0, TWO: 2, MINUS: -1, TOP: 0x80000000 }, size);

      expect([0xffffffff, -0x80000000].map((value) => named(value, 32))).toEqual(["MINUS", "TOP"]);
      expect([0xff, 0xffffffff].map((value) => named(value, 8))).toEqual(["MINUS", 0xffffffff]);
      expect([2 ** 32, 2 ** 32 + 2, 0xffffffff, -0x80000000].map((value) => named(value, 64))).toEqual([
        2 ** 32,
        2 ** 32 + 2,
        0xffffffff,
        -0x80000000,
      ]);
    });

    it("finds a constant that is a boolean, and the number of one for a boolean", () => {
      expect([true, false].map((value) => decodeConstant(value, { DEBUG: true, QUIET: false }))).toEqual(["DEBUG", "QUIET"]);
      expect([true, false].map((value) => decodeConstant(value, constants))).toEqual(["ONE", "NONE"]);
    });
  });

  describe("decodeBitmask()", () => {
    it("lists the set constants in declaration order and the remaining bits as hex", () => {
      const set: ConstantSet = { constants: { C: 4, A: 1, B: 2 } };
      expect(decodeBitmask(uint64(0x7), set, 32)).toEqual(["C", "A", "B"]);
      expect(decodeBitmask(uint64(0x15), set, 32)).toEqual(["C", "A", "0x10"]);
    });

    it("matches the constants with more bits first, and of those with as many the one declared first", () => {
      expect(decodeBitmask(uint64(0x101000), { constants: { O_DSYNC: 0x1000, O_SYNC: 0x101000 } }, 32)).toEqual(["O_SYNC"]);
      expect(decodeBitmask(uint64(0x7), { constants: { A: 0x3, B: 0x6 } }, 32)).toEqual(["A", "0x4"]);
      expect(decodeBitmask(uint64(0x7), { constants: { B: 0x6, A: 0x3 } }, 32)).toEqual(["B", "0x1"]);
    });

    it("decodes bits above 32, also of constants above 2^53 that are powers of two", () => {
      const set: ConstantSet = { constants: { LOW: 1, HIGH: 2 ** 40, TOP: 2 ** 63 } };
      expect(decodeBitmask(uint64("0x8000010000000001"), set, 64)).toEqual(["LOW", "HIGH", "TOP"]);
      expect(decodeBitmask(uint64("0x200000000"), set, 64)).toEqual(["0x200000000"]);
      expect(decodeBitmask(uint64("0x200000010"), set, 64)).toEqual(["0x200000010"]);
    });

    it("shows a constant of 0 only if no bit is set", () => {
      const set: ConstantSet = { constants: { NONE: 0, A: 1 } };
      expect(decodeBitmask(uint64(0), set, 32)).toEqual(["NONE"]);
      expect(decodeBitmask(uint64(1), set, 32)).toEqual(["A"]);
      expect(decodeBitmask(uint64(0), { constants: { A: 1 } }, 32)).toEqual([]);
    });

    it("compares all 64 bits of a constant beyond 2^53, which is text", () => {
      const set: ConstantSet = { constants: { A: 1, MOST: "9223372036854775807", ALL: "18446744073709551615" } };
      expect(decodeBitmask(uint64("0xffffffffffffffff"), set, 64)).toEqual(["ALL"]);
      expect(decodeBitmask(uint64("0x7fffffffffffffff"), set, 64)).toEqual(["MOST"]);
      expect(decodeBitmask(uint64("0x7ffffffffffffffd"), set, 64)).toEqual(["A", "0x7ffffffffffffffc"]);
      expect(decodeBitmask(uint64(4), set, 32)).toEqual(["0x4"]);
      expect(decodeBitmask(uint64("0x8000000000000001"), { constants: { A: 1, TOP: "-9223372036854775808" } }, 64)).toEqual(["A", "TOP"]);
    });

    it("gives a constant below 0 as many bits as the type of the value", () => {
      const set: ConstantSet = { constants: { NONE: 0, A: 1, B: 2, ALL: -1 } };
      expect(decodeBitmask(uint64("0xffffffffffffffff"), set, 64)).toEqual(["ALL"]);
      expect(decodeBitmask(uint64("0xffffffff"), set, 32)).toEqual(["ALL"]);
      expect(decodeBitmask(uint64("0xffffffff"), set, 64)).toEqual(["A", "B", "0xfffffffc"]);
      expect(decodeBitmask(uint64("0xff"), set, 8)).toEqual(["ALL"]);
      expect(decodeBitmask(uint64("0x1ffffffff"), set, 64)).toEqual(["A", "B", "0x1fffffffc"]);
      expect(decodeBitmask(uint64(3), set, 32)).toEqual(["A", "B"]);
      expect(decodeBitmask(uint64(0), set, 32)).toEqual(["NONE"]);

      const top: ConstantSet = { constants: { TOP: -0x80000000, TWO: 0xc0000000 } };
      expect(decodeBitmask(uint64(0x80000000), top, 32)).toEqual(["TOP"]);
      expect(decodeBitmask(uint64(0xc0000000), top, 32)).toEqual(["TWO"]);
      expect(decodeBitmask(uint64("0xffffffff80000000"), top, 64)).toEqual(["TOP"]);
    });

    it("never shows a constant that isn't 0 and has none of the 64 bits", () => {
      expect(decodeBitmask(uint64(5), { constants: { HUGE: 2 ** 64, A: 1 } }, 32)).toEqual(["A", "0x4"]);
    });

    it("names the enum field first and uses up its bits", () => {
      const set: ConstantSet = { constants: { O_CREAT: 0x40, O_X: 0x2 }, enumMask: 0x3, enumConstants: { O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2 } };
      expect(decodeBitmask(uint64(0x42), set, 32)).toEqual(["O_RDWR", "O_CREAT"]);
      expect(decodeBitmask(uint64(0x40), set, 32)).toEqual(["O_RDONLY", "O_CREAT"]);
      expect(decodeBitmask(uint64(0x43), set, 32)).toEqual(["O_CREAT", "O_X", "0x1"]);
    });
  });

  describe("unambiguousConstants()", () => {
    it("leaves out the constants that have the same value, and names the first two", () => {
      expect(unambiguousConstants({ ENCRYPT_MODE: 1, DECRYPT_MODE: 2, PUBLIC_KEY: 1, UNWRAP_MODE: 4 })).toEqual({
        constants: { DECRYPT_MODE: 2, UNWRAP_MODE: 4 },
        sameValue: ["ENCRYPT_MODE", "PUBLIC_KEY"],
      });
    });

    it("gives the same constants if each has its own value", () => {
      const constants = { ENCRYPT_MODE: 1, DECRYPT_MODE: 2 };

      expect(unambiguousConstants(constants).constants).toBe(constants);
      expect(unambiguousConstants(constants).sameValue).toBeUndefined();
    });
  });
});
