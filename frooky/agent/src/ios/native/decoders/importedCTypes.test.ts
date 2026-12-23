import { decodeImportedCMemory, importedCKindOf } from "./importedCTypes";

describe("importedCKindOf()", () => {
  it("knows the C type of a C enum, an option set and a typed constant of the SDK, and no other type", () => {
    expect(importedCKindOf("__C.NSDataWritingOptions")).toBe("uint64");
    expect(importedCKindOf("__C.CLAuthorizationStatus")).toBe("int32");
    expect(importedCKindOf("__C.NSURLResourceKey")).toBe("object");
    expect(importedCKindOf("__C.NoTypeOfTheSdk")).toBeUndefined();
    expect(importedCKindOf("Swift.Int")).toBeUndefined();
  });
});

describe("decodeImportedCMemory()", () => {
  it("reads a value as the C type of its imported C type", () => {
    const i32 = Memory.alloc(4).writeS32(-25300);
    const u64 = Memory.alloc(8).writeU64(uint64("18446744073709551615"));
    expect(decodeImportedCMemory("int32", i32)).toBe(-25300);
    expect(decodeImportedCMemory("uint64", u64)).toEqual(uint64("18446744073709551615"));
  });
});
