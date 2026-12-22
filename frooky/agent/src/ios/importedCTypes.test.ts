import { importedCKindOf } from "./importedCTypes";

describe("importedCKindOf()", () => {
  it("knows the C type of a C enum, an option set and a typed constant of the SDK, and no other type", () => {
    expect(importedCKindOf("__C.NSDataWritingOptions")).toBe("uint64");
    expect(importedCKindOf("__C.CLAuthorizationStatus")).toBe("int32");
    expect(importedCKindOf("__C.NSURLResourceKey")).toBe("object");
    expect(importedCKindOf("__C.NoTypeOfTheSdk")).toBeUndefined();
    expect(importedCKindOf("Swift.Int")).toBeUndefined();
  });
});
