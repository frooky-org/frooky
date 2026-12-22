import { decode, decodeImported, decoderFor, optionalMetadata } from "./swiftDecoderTestSupport";

describe("SwiftConstantsDecoder and SwiftBitmaskDecoder", () => {
  const constants = { ENCRYPT: 1, DECRYPT: 2, MINUS_ONE: -1 };
  const flags = { ATOMIC: 1, WITHOUT_OVERWRITING: 2, COMPLETE_PROTECTION: 4 };

  it("names a constant of an integer or imported C enum, and keeps a value without a name", () => {
    const settings = { decoder: "constant" as const, decoderOptions: { constants } };

    expect([
      decode("Swift.Int32", 2, settings),
      decode("Swift.Int8", -1, settings),
      decode("Swift.Int", int64(2), settings),
      decode("A", int64(2), settings, "Swift.Int"),
      decodeImported("__C.CLAuthorizationStatus", Memory.alloc(4).writeS32(1), settings),
      decode("Swift.Int32", 3, settings),
      decode("Swift.Int", int64(9), settings),
      decode("Swift.Int?", null, settings, optionalMetadata("Swift.Int")),
    ]).toEqual(["DECRYPT", "MINUS_ONE", "DECRYPT", "DECRYPT", "ENCRYPT", 3, "9", null]);
  });

  it("names the set bits of an integer, and the bits without a name in hex", () => {
    const settings = { decoder: "bitmask" as const, decoderOptions: { constants: flags } };

    expect([
      decode("Swift.UInt32", 6, settings),
      decode("Swift.UInt", uint64(17), settings),
      decode("A", uint64(5), settings, "Swift.UInt"),
      decodeImported("__C.NSDataWritingOptions", Memory.alloc(8).writeU64(5), settings),
      decode("Swift.UInt?", null, settings, optionalMetadata("Swift.UInt")),
    ]).toEqual([
      ["WITHOUT_OVERWRITING", "COMPLETE_PROTECTION"],
      ["ATOMIC", "0x10"],
      ["ATOMIC", "COMPLETE_PROTECTION"],
      ["ATOMIC", "COMPLETE_PROTECTION"],
      null,
    ]);
  });

  it("names the rawValue of an OptionSet written in Swift", () => {
    const type = "Foundation.JSONEncoder.OutputFormatting";
    const constants = { prettyPrinted: 1, sortedKeys: 2 };
    const bitmask = { decoder: "bitmask" as const, decoderOptions: { constants } };
    const constant = { decoder: "constant" as const, decoderOptions: { constants } };

    expect([
      decode(type, { rawValue: uint64(3) }),
      decode(type, { rawValue: uint64(3) }, bitmask),
      decode(type, { rawValue: uint64(10) }, bitmask),
      decode(type, { rawValue: uint64(0) }, bitmask),
      decode(type, { rawValue: uint64(2) }, constant),
      decode(type, { rawValue: uint64(3) }, constant),
      decode("A", { rawValue: uint64(1) }, bitmask, type),
      decode(`${type}?`, { some: { rawValue: uint64(2) } }, bitmask, optionalMetadata(type)),
      decode(`${type}?`, null, bitmask, optionalMetadata(type)),
    ]).toEqual([
      { rawValue: "3" },
      ["prettyPrinted", "sortedKeys"],
      ["sortedKeys", "0x8"],
      [],
      "sortedKeys",
      "3",
      ["prettyPrinted"],
      ["sortedKeys"],
      null,
    ]);
  });

  it("throws without constants", () => {
    expect(() => decoderFor("Swift.Int", { decoder: "constant" })).toThrow("needs its constants");
    expect(() => decoderFor("Swift.Int", { decoder: "bitmask" })).toThrow("needs its constants");
  });
});
