import type { FridaFundamentalType } from "./nativeFridaType";
import { FUNDAMENTAL_TYPE_SIZES } from "./nativeFridaType";
import { numberInRegister, readBits, readNumbers } from "./nativeMemory";

describe("readNumbers()", () => {
  it("gives the same as numberInRegister() for each number, of every type", () => {
    const words = [
      ...["0x0000000000000001", "0xffffffffffffffff", "0x00ff807f01020304", "0x8000000000000000", "0x001fffffffffffff", "0x0020000000000000"],
      ...["0x7ff0000000000000", "0xfff0000000000000", "0x7ff8000000000000", "0x7f800000ff800000", "0x7fc000003fc00000", "0x3ff8000000000000"],
    ];
    const memory = Memory.alloc(words.length * 8);
    words.forEach((word, i) => memory.add(i * 8).writeU64(uint64(word)));

    for (const [name, size] of Object.entries(FUNDAMENTAL_TYPE_SIZES)) {
      if (name === "void") continue;
      const type = name as FridaFundamentalType;
      const count = (words.length * 8) / size;
      const expected = Array.from({ length: count }, (_, i) => numberInRegister(readBits(memory.add(i * size), size), type));
      expect([type, readNumbers(memory, count, type)]).toEqual([type, expected]);
    }
  });

  it("reads nothing for an array without elements", () => {
    expect(readNumbers(NULL, 0, "int")).toEqual([]);
  });
});
