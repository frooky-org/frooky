import { cgFloatType, decode, decodeAppValue, decodeImported, optionalMetadata } from "./swiftDecoderTestSupport";

describe("SwiftHexDecoder", () => {
  it("decodes a String, a Character and Data as the hex of their bytes, up to maxLength bytes, also on generic parameters", () => {
    expect([
      decode("Swift.String", "frooky", { decoder: "hex", maxLength: 3 }),
      decode("Swift.Character", { _str: "é" }, { decoder: "hex" }),
      decode("Swift.String?", { some: "A" }, { decoder: "hex" }, optionalMetadata("Swift.String")),
      decodeAppValue("Foundation.Data", "binaryData", { decoder: "hex" }),
      decodeAppValue("Foundation.Data", "textData", { decoder: "hex", maxLength: 3 }),
      decodeAppValue("A", "binaryData", { decoder: "hex" }),
      decode("A", "frooky", { decoder: "hex", maxLength: 3 }, "Swift.String"),
      decode("A", { _str: "é" }, { decoder: "hex" }, "Swift.Character"),
      decodeAppValue("A", "url", { decoder: "hex" }),
    ]).toEqual(["0x66726f...", "0xc3a9", "0x41", "0x00ff41", "0x66726f...", "0x00ff41", "0x66726f...", "0xc3a9", "https://mas.owasp.org/MASTG/"]);
  });

  it("decodes an integer as the bits of its size", () => {
    expect([
      decode("Swift.Int8", -1, { decoder: "hex" }),
      decode("Swift.Int16", -2, { decoder: "hex" }),
      decode("Swift.Int32?", { some: -1 }, { decoder: "hex" }, optionalMetadata("Swift.Int32")),
      decode("Swift.Int", int64(255), { decoder: "hex" }),
      decode("Swift.Int", int64(-1), { decoder: "hex" }),
      decode("Swift.UInt64", uint64("18446744073709551615"), { decoder: "hex" }),
      decode("A", int64(255), { decoder: "hex" }, "Swift.Int"),
      decodeImported("__C.NSDataWritingOptions", Memory.alloc(8).writeU64(5), { decoder: "hex" }),
    ]).toEqual(["0xff", "0xfffe", "0xffffffff", "0xff", "0xffffffffffffffff", "0xffffffffffffffff", "0xff", "0x5"]);
  });

  it("decodes a Float, a Double and a CGFloat as their IEEE 754 bits, and nil as null", () => {
    expect([
      decode("Swift.Float", 1.5, { decoder: "hex" }),
      decode("Swift.Double", 1.5, { decoder: "hex" }),
      decode("A", 1.5, { decoder: "hex" }, "Swift.Double"),
      decode(cgFloatType(), { native: 1.5 }, { decoder: "hex" }),
      decode("Swift.Double?", null, { decoder: "hex" }, optionalMetadata("Swift.Double")),
    ]).toEqual(["0x3fc00000", "0x3ff8000000000000", "0x3ff8000000000000", "0x3ff8000000000000", null]);
  });
});
